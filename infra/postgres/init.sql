-- =============================================================================
-- TimescaleDB Schema for Global Rate Limiter Analytics
-- =============================================================================
-- This script initializes the PostgreSQL database with TimescaleDB extension,
-- creates the core hypertable for request logs, and sets up indexes and
-- materialized views for efficient 10/15/30-day trend aggregations.
-- =============================================================================

-- Enable TimescaleDB extension
CREATE EXTENSION IF NOT EXISTS timescaledb;

-- ---------------------------------------------------------------------------
-- Table: client_configs
-- Stores per-client rate limit configurations.
-- The rate-limiter service caches these in-process but uses this as source of truth.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS client_configs (
  id           SERIAL PRIMARY KEY,
  client_id    VARCHAR(255) NOT NULL UNIQUE,
  display_name VARCHAR(255) NOT NULL,
  -- Per-target API limits stored as JSONB for flexibility:
  -- e.g. {"stripe": {"limit": 100, "window_ms": 60000}, "openai": {"limit": 5000, "window_ms": 60000}}
  limits       JSONB        NOT NULL DEFAULT '{}',
  fail_mode    VARCHAR(10)  NOT NULL DEFAULT 'open'  CHECK (fail_mode IN ('open', 'closed')),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Seed with example clients matching the doc requirements
INSERT INTO client_configs (client_id, display_name, limits) VALUES
  ('client-a', 'Client A', '{"*": {"limit": 100, "window_ms": 60000}}'),
  ('client-b', 'Client B', '{"*": {"limit": 5000, "window_ms": 60000}}'),
  ('client-demo', 'Demo Client', '{"stripe": {"limit": 200, "window_ms": 60000}, "openai": {"limit": 60, "window_ms": 60000}}')
ON CONFLICT (client_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Table: request_logs (TimescaleDB Hypertable)
-- Every approved/denied request is logged here asynchronously.
-- Primary key is (id, timestamp) to satisfy TimescaleDB partitioning.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS request_logs (
  id               BIGSERIAL,
  client_id        VARCHAR(255)  NOT NULL,
  api_target       VARCHAR(255)  NOT NULL,        -- e.g. "stripe", "openai", "logistics-api"
  allowed          BOOLEAN       NOT NULL,         -- true = approved, false = rate-limited (429)
  timestamp        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  response_time_ms INTEGER,                        -- optional: upstream response time for billing
  remaining_quota  INTEGER,                        -- quota remaining after this request
  instance_id      VARCHAR(255),                   -- which rate-limiter instance handled it
  retry_after_ms   INTEGER,                        -- ms until limit resets (populated when denied)
  request_id       VARCHAR(64),                    -- propagated X-Request-ID for tracing
  PRIMARY KEY (id, timestamp)
);

-- Convert to TimescaleDB hypertable, partitioned by timestamp (7-day chunks)
SELECT create_hypertable(
  'request_logs',
  'timestamp',
  chunk_time_interval => INTERVAL '7 days',
  if_not_exists => TRUE
);

-- Indexes for common dashboard query patterns
CREATE INDEX IF NOT EXISTS idx_logs_client_time   ON request_logs (client_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_logs_target_time   ON request_logs (api_target, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_logs_allowed_time  ON request_logs (allowed, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_logs_instance      ON request_logs (instance_id, timestamp DESC);

-- ---------------------------------------------------------------------------
-- Materialized View: hourly_stats
-- Pre-aggregated stats per client + api_target per hour.
-- Powers real-time dashboard charts without scanning raw rows.
-- ---------------------------------------------------------------------------
CREATE MATERIALIZED VIEW IF NOT EXISTS hourly_stats
WITH (timescaledb.continuous) AS
SELECT
  time_bucket('1 hour', timestamp)  AS bucket,
  client_id,
  api_target,
  COUNT(*)                           AS total_requests,
  COUNT(*) FILTER (WHERE allowed)    AS allowed_requests,
  COUNT(*) FILTER (WHERE NOT allowed) AS denied_requests,
  AVG(response_time_ms)              AS avg_response_ms,
  MAX(response_time_ms)              AS max_response_ms,
  MIN(remaining_quota)               AS min_quota_remaining
FROM request_logs
GROUP BY bucket, client_id, api_target
WITH NO DATA;

-- Refresh policy: update hourly_stats every 5 minutes, covering the last 6 hours
SELECT add_continuous_aggregate_policy(
  'hourly_stats',
  start_offset => INTERVAL '6 hours',
  end_offset   => INTERVAL '5 minutes',
  schedule_interval => INTERVAL '5 minutes',
  if_not_exists => TRUE
);

-- ---------------------------------------------------------------------------
-- Materialized View: daily_stats
-- Daily aggregation for the 10/15/30-day trend graphs in the dashboard.
-- ---------------------------------------------------------------------------
CREATE MATERIALIZED VIEW IF NOT EXISTS daily_stats
WITH (timescaledb.continuous) AS
SELECT
  time_bucket('1 day', timestamp)    AS bucket,
  client_id,
  api_target,
  COUNT(*)                           AS total_requests,
  COUNT(*) FILTER (WHERE allowed)    AS allowed_requests,
  COUNT(*) FILTER (WHERE NOT allowed) AS denied_requests,
  AVG(response_time_ms)              AS avg_response_ms,
  PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY response_time_ms) AS p95_response_ms,
  AVG(remaining_quota)               AS avg_quota_remaining
FROM request_logs
GROUP BY bucket, client_id, api_target
WITH NO DATA;

-- Explicitly enable real-time aggregation (combines materialized data with recent unmaterialized raw data)
ALTER MATERIALIZED VIEW hourly_stats SET (timescaledb.materialized_only = false);
ALTER MATERIALIZED VIEW daily_stats SET (timescaledb.materialized_only = false);

SELECT add_continuous_aggregate_policy(
  'daily_stats',
  start_offset => INTERVAL '35 days',
  end_offset   => INTERVAL '1 day',
  schedule_interval => INTERVAL '1 hour',
  if_not_exists => TRUE
);

-- ---------------------------------------------------------------------------
-- Table: incidents
-- Logs circuit breaker trips (Redis unavailability events) for ops alerting.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS incidents (
  id          SERIAL PRIMARY KEY,
  instance_id VARCHAR(255)  NOT NULL,
  type        VARCHAR(50)   NOT NULL,  -- e.g. 'circuit_open', 'circuit_close', 'redis_timeout'
  details     JSONB         NOT NULL DEFAULT '{}',
  occurred_at TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_incidents_time ON incidents (occurred_at DESC);

-- ---------------------------------------------------------------------------
-- Retention Policy: auto-drop raw logs older than 90 days
-- TimescaleDB drops entire chunks, which is vastly faster than DELETE.
-- ---------------------------------------------------------------------------
SELECT add_retention_policy(
  'request_logs',
  INTERVAL '90 days',
  if_not_exists => TRUE
);
