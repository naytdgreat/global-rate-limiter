# Global Rate Limiter as a Service

> **High-Availability distributed rate limiter** for external APIs — sub-millisecond checks, atomic sliding-window algorithm, fail-open circuit breaker, real-time analytics dashboard.

## Architecture

![Architecture Diagram](./diagrams/architecture.jpg)

---

## Tech Stack

| Layer | Technology | Purpose |
|---|---|---|
| Rate Limiter Core | Node.js + TypeScript + Express | Ultra-low-latency HTTP service |
| Algorithm | Sliding Window Log (Redis ZSET + Lua) | Atomic, race-condition-proof rate limiting |
| Alternative Algorithm | GCRA (Redis STRING + Lua) | O(1) memory, smoother enforcement, strict spacing |
| Shared State | Redis 7 | Sub-ms in-memory ops; single source of truth |
| Analytics Storage | PostgreSQL 16 + TimescaleDB | Time-series hypertables, continuous aggregates |
| Log Pipeline | Bull (Redis queue) | Async fire-and-forget from hot path |
| Dashboard | Next.js + Socket.io + Recharts | Real-time monitoring UI |
| Load Balancer | Nginx | Distributes requests across 3 limiter replicas |
| Tests | Vitest + k6 | Unit/race tests + load benchmarks |
| Containerization | Docker + Docker Compose | Single-command spin-up |

---

## Quick Start

### Prerequisites
- [Docker Desktop](https://www.docker.com/products/docker-desktop/) installed and running

### 1. Clone & Launch

```bash
git clone <repo-url>
cd global-rate-limiter

# Build all images and start the full stack
docker compose up --build
```

This starts:
- **Redis** on port `6379`
- **PostgreSQL/TimescaleDB** on port `5432`
- **Rate Limiter** (3 replicas behind Nginx) on port `80`
- **Log Worker** (background)
- **Dashboard** on port `3001`

Wait ~30 seconds for all health checks to pass. You'll see `✅ Rate Limiter Service listening` logs from all 3 replicas.

### 2. View the Dashboard

Open **http://localhost:3001** in your browser. You'll see:
- Real-time allow/deny counters (live Socket.io push every 2s)
- 10/15/30-day trend charts
- Per-client filter controls

---

## API Reference

All requests go through Nginx on port `80`, which load-balances across the 3 replicas.

### Check Rate Limit

```http
POST http://localhost:80/check
Content-Type: application/json

{
  "clientId": "client-a",
  "apiTarget": "stripe"
}
```

**Allowed (200):**
```json
{
  "allowed": true,
  "remaining": 42,
  "limit": 100,
  "windowMs": 60000,
  "requestId": "uuid"
}
```
Headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

**Rate Limited (429):**
```json
{
  "allowed": false,
  "remaining": 0,
  "retryAfterMs": 12345,
  "message": "Rate limit exceeded. Retry after 13s.",
  "requestId": "uuid"
}
```
Headers: `Retry-After` (seconds)

### Health Probes

```bash
# Liveness
curl http://localhost:80/health/live

# Readiness (checks Redis)
curl http://localhost:80/health/ready
```

### Admin: Get Client Config

```bash
curl -H "X-Admin-Token: change-me-in-production" \
  http://localhost:80/config/client-a
```

### Admin: Upsert Client Config

```bash
curl -X POST http://localhost:80/config \
  -H "Content-Type: application/json" \
  -H "X-Admin-Token: change-me-in-production" \
  -d '{
    "clientId": "client-new",
    "displayName": "New Client",
    "failMode": "open",
    "limits": {
      "*": { "limit": 200, "windowMs": 60000 },
      "openai": { "limit": 60, "windowMs": 60000 }
    }
  }'
```

---

## Running Tests

### Unit Tests (Race Conditions, Circuit Breaker)

Because the Docker images are heavily optimized for production, development tools like `vitest` are stripped out of the final container. 

To run the tests, run them locally on your machine (requires Node.js 20+):

```bash
cd packages/rate-limiter
npm install

# Run the tests (they will automatically connect to the Redis container running on port 6379)
npm run test
```

Unit tests cover:
- ✅ Basic allow/deny behavior
- ✅ **Race condition**: 20 concurrent requests with limit=10 → exactly 10 allowed
- ✅ Window boundary expiry (requests slide out at the right time)
- ✅ Retry-after calculation accuracy
- ✅ NOSCRIPT error auto-recovery (Redis script cache flush)
- ✅ Circuit breaker fail-open behavior
- ✅ Circuit breaker fail-closed behavior
- ✅ Two clients don't share quota

### Load & Performance Tests (k6)

> Requires [k6](https://k6.io/docs/get-started/installation/) installed.

```bash
# Full stack must be running (docker compose up)

# Default test: 500 VUs, sustained + burst scenarios
k6 run packages/rate-limiter/tests/load/k6-load.js

# Custom duration/VUs
k6 run --vus 200 --duration 60s packages/rate-limiter/tests/load/k6-load.js

# Rate-limit accuracy test (100 req/min limit, send 110, verify 100 allowed)
k6 run --env SCENARIO=accuracy packages/rate-limiter/tests/load/k6-load.js
```

**SLA Thresholds enforced by k6:**
- P95 check latency < **5ms** (sustained load)
- P99 check latency < **10ms** (burst)
- HTTP error rate < **1%**
- 5xx responses < **10 total**

---

## Verifying Edge Cases

### 1. Rate Limit Accuracy

Send 110 requests to a client with a 100 req/min limit:

```bash
# Bash loop
for i in $(seq 1 110); do
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X POST http://localhost/check \
    -H "Content-Type: application/json" \
    -d '{"clientId":"client-a","apiTarget":"stripe"}')
  echo "Request $i: $STATUS"
done
```

Expected: first 100 → `200`, requests 101–110 → `429`.

### 2. Fail-Open (Circuit Breaker)

Stop Redis while the service is running:

```bash
docker compose stop redis
```

Send a request:
```bash
curl -X POST http://localhost/check \
  -H "Content-Type: application/json" \
  -d '{"clientId":"client-a","apiTarget":"stripe"}'
```

Expected: `200 allowed: true` (fail-open) with a WARN log in the limiter. After restarting Redis (`docker compose start redis`), normal rate limiting resumes within ~10 seconds (circuit half-open probe).

### 3. Multi-Instance Accuracy

All 3 replicas share the same Redis. Their quotas are shared. Verify this by checking the `X-Instance-ID` header in responses while firing requests:

```bash
for i in $(seq 1 20); do
  curl -s -D - -X POST http://localhost/check \
    -H "Content-Type: application/json" \
    -d '{"clientId":"client-a","apiTarget":"stripe"}' | grep -E "X-Request-ID|HTTP/"
done
```

You'll see requests handled by different instances (`limiter-1`, `limiter-2`, `limiter-3`) all enforcing the same shared limit.

### 4. Dashboard Real-Time Updates

1. Open http://localhost:3001
2. In another terminal, fire 200 requests rapidly
3. Watch the "Live (60s window)" pie chart update in real-time

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Rate limiter HTTP port |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string |
| `DATABASE_URL` | `postgresql://...` | PostgreSQL connection string |
| `FAIL_MODE` | `open` | `open` = allow on Redis failure; `closed` = deny |
| `INSTANCE_ID` | `hostname-pid` | Unique identifier for this replica |
| `ADMIN_TOKEN` | `dev-admin-token` | Token for admin config endpoints |
| `LOG_LEVEL` | `info` | Winston log level |
| `RATE_LIMIT_ALGORITHM` | `sliding_window` | `sliding_window` or `gcra` — selects the rate limiting algorithm |
| `GCRA_BURST_SIZE` | `0` | GCRA only: extra back-to-back requests allowed above the steady rate. `0` = strict spacing; `N` = N additional rapid-fire requests before throttle |
| `BATCH_SIZE` | `500` | Log worker DB batch size |
| `FLUSH_INTERVAL_MS` | `500` | Log worker flush interval |

---

## Project Structure

```
global-rate-limiter/
├── packages/
│   ├── rate-limiter/       # Core rate-limit service (TypeScript)
│   │   ├── src/
│   │   │   ├── server.ts           # Express entry point
│   │   │   ├── limiter/
│   │   │   │   ├── slidingWindow.ts    # Lua script + Redis ZSET logic
│   │   │   │   ├── circuitBreaker.ts   # Fail-open/closed via opossum
│   │   │   │   └── configStore.ts      # LRU config cache
│   │   │   ├── queue/
│   │   │   │   └── logProducer.ts      # Bull async log producer
│   │   │   └── routes/
│   │   │       ├── check.ts            # POST /check
│   │   │       ├── config.ts           # Admin config CRUD
│   │   │       └── health.ts           # /health/live, /health/ready
│   │   └── tests/
│   │       ├── unit/
│   │       │   ├── slidingWindow.test.ts
│   │       │   └── circuitBreaker.test.ts
│   │       └── load/
│   │           └── k6-load.js
│   │
│   ├── log-worker/         # Async TimescaleDB writer
│   │   └── src/
│   │       ├── worker.ts           # Bull consumer + micro-batching
│   │       └── db/timescale.ts     # UNNEST bulk insert
│   │
│   └── dashboard/          # Next.js monitoring UI
│       ├── app/
│       │   ├── page.tsx            # Main dashboard (SSR + client)
│       │   └── api/
│       │       ├── analytics/route.ts  # Historical trends API
│       │       └── clients/route.ts    # Client list API
│       └── server.js           # Custom server with Socket.io
│
├── infra/
│   ├── postgres/init.sql   # TimescaleDB schema + continuous aggregates
│   ├── redis/redis.conf    # Redis tuning (no persistence, allkeys-lru)
│   └── nginx/nginx.conf    # Least-conn load balancer
│
├── diagrams/
│   └── architecture.jpg    # System architecture diagram
│
├── Dockerfile.limiter
├── Dockerfile.worker
├── Dockerfile.dashboard
├── docker-compose.yml
└── README.md
```

---

## Design Decisions

### Why Sliding Window Log over Token Bucket?
The Token Bucket algorithm requires synchronizing the "token refill rate" across replicas — complex and error-prone. The Sliding Window Log with Redis ZSETs provides a single atomic source of truth: every check is one Lua call to Redis.

### Why Lua script (EVALSHA)?
The check-and-increment sequence must be atomic. Without Lua, you'd need `WATCH/MULTI/EXEC` (optimistic locking) which has retry overhead. Lua scripts execute atomically inside the Redis engine — no concurrent interleaving possible.

### Why Fail-Open?
A rate limiter that blocks ALL traffic when Redis goes down is worse than one that lets some excess traffic through. The cost of over-serving during a Redis blip is a few extra 3rd-party requests. The cost of fail-closed is complete application downtime.

### Why TimescaleDB over plain PostgreSQL?
- `time_bucket()` aggregate functions run directly on hypertable partitions — 10–100× faster than full-table scans
- Continuous aggregate views pre-compute hourly/daily stats automatically
- `add_retention_policy` drops old data at the partition level (no slow DELETEs)

### GCRA vs Sliding Window Log — When to Use Which?

| Criterion | Sliding Window Log | GCRA |
|---|---|---|
| Redis memory per client | O(N) — one ZSET member per request | O(1) — one STRING (TAT) per client |
| Redis ops per check | ZREMRANGEBYSCORE + ZCARD + ZADD | GET + SET |
| Burst pattern | Allows any N requests inside the rolling window (bursty) | Enforces steady inter-request spacing (smooth) |
| Window boundary issue | Potential "double spend" at boundary if window is large | None — no fixed boundary |
| Retry-after accuracy | ms-accurate (oldest entry in ZSET) | ms-accurate (TAT arithmetic) |
| Configurability | Just limit + windowMs | limit + windowMs + burst_size |

**Rule of thumb**: Use `sliding_window` (default) for general API rate limiting where clients expect quota replenishment at a natural window reset. Use `gcra` for strict throughput enforcement (e.g. messaging buses, streaming APIs) where bursty clients must be throttled at a steady pace.

Switch algorithm by modifying the `RATE_LIMIT_ALGORITHM` variable under the `x-rate-limiter-env` YAML anchor at the top of `docker-compose.yml`. This ensures that all 3 replicas use the same configuration globally:
```yaml
x-rate-limiter-env: &rate-limiter-env
  # ...
  RATE_LIMIT_ALGORITHM: gcra  # options: sliding_window | gcra
  GCRA_BURST_SIZE: 5          # extra burst requests (gcra only)
```
Both algorithms share the same response format and headers — the only extra header is `X-RateLimit-Algorithm` which identifies which algorithm processed the request.

---

## Stopping the Stack

```bash
# Stop all containers
docker compose down

# Stop and remove volumes (wipes DB data)
docker compose down -v
```
