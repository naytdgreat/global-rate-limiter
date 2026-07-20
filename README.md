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

**PowerShell equivalent:**
```powershell
1..110 | ForEach-Object {
  $status = (Invoke-WebRequest -Method POST -Uri "http://localhost/check" -Headers @{"Content-Type"="application/json"} -Body '{"clientId":"client-a","apiTarget":"stripe"}' -UseBasicParsing -SkipHttpErrorCheck).StatusCode
  Write-Host "Request $($_): $status"
}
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
# Bash
for i in $(seq 1 20); do
  curl -s -D - -X POST http://localhost/check \
    -H "Content-Type: application/json" \
    -d '{"clientId":"client-a","apiTarget":"stripe"}' | grep -E "X-Request-ID|HTTP/"
done
```

**PowerShell equivalent:**
```powershell
1..20 | ForEach-Object {
  $resp = Invoke-WebRequest -Method POST -Uri "http://localhost/check" -Headers @{"Content-Type"="application/json"} -Body '{"clientId":"client-a","apiTarget":"stripe"}' -UseBasicParsing -SkipHttpErrorCheck
  Write-Host "HTTP $($resp.StatusCode) | X-Request-ID: $($resp.Headers['X-Request-ID']) | X-Instance-ID: $($resp.Headers['X-Instance-ID'])"
}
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

### Rate Limiting Algorithms: GCRA vs Sliding Window Log

The service supports two different rate-limiting algorithms. Only one algorithm can be active globally at a time, determined by the `docker-compose.yml` configuration.

#### 1. Sliding Window Log (Default)
This algorithm records the exact timestamp of every request in a Redis Sorted Set (`ZSET`). Before allowing a new request, it drops timestamps older than the rolling window, counts the remaining elements, and checks if it exceeds the limit.
- **Pros**:
  - **Accuracy**: Enforces limits perfectly against a rolling time window.
  - **Bursty**: Allows the client to spend their entire quota instantly. If the limit is 60/min, they can send 60 requests in 1 second and then wait 59 seconds. This is often preferred for standard public APIs.
- **Cons**:
  - **Memory usage**: `O(N)` where N is the number of requests in the window. Storing a large burst of timestamps consumes more Redis memory.
  - **Redis Load**: Requires multiple operations (`ZREMRANGEBYSCORE`, `ZCARD`, and `ZADD`) for every check.

#### 2. GCRA (Generic Cell Rate Algorithm)
Inspired by networking hardware, GCRA operates on a "leaky bucket" concept but without background timers. It uses a single Redis `STRING` per client to store the "Theoretical Arrival Time" (TAT) of the next allowed request. 
- **Pros**:
  - **Memory usage**: `O(1)`. Only stores a single timestamp string per client, regardless of the limit.
  - **Ultra-fast**: Only requires simple arithmetic (`GET` + `SET`) in Redis.
  - **Traffic Smoothing**: Enforces a steady, smooth pace of requests instead of massive bursts, protecting backend services from "thundering herds".
- **Cons**:
  - **Strict spacing**: If the limit is 60/min, GCRA enforces a pace of 1 request per second. Rapid bursts are aggressively rejected unless a `GCRA_BURST_SIZE` is configured.

#### Switching Algorithms
Switch the active algorithm by modifying the `RATE_LIMIT_ALGORITHM` variable under the `x-rate-limiter-env` YAML anchor at the top of `docker-compose.yml`. This ensures that all 3 replicas use the same configuration globally:
```yaml
x-rate-limiter-env: &rate-limiter-env
  # ...
  RATE_LIMIT_ALGORITHM: gcra  # options: sliding_window | gcra
  GCRA_BURST_SIZE: 5          # extra burst requests (gcra only)
```
After modifying the file, apply the changes with:
```bash
docker compose up -d
```
*Note: Both algorithms share the same response format and headers — the only extra header is `X-RateLimit-Algorithm` which identifies which algorithm processed the request.*

### Testing the Algorithms

To see the stark difference between the two algorithms, you can blast the service with a burst of traffic using a simple Bash loop.

**Prerequisite**: The `init.sql` script creates a `client-demo` with a limit of 60 requests per minute for the `openai` target.

**Test 1: Sliding Window Log (Bursty)**
1. Ensure `RATE_LIMIT_ALGORITHM` is set to `sliding_window` in `docker-compose.yml` and run `docker compose up -d`.
2. Fire a rapid burst of 80 requests:
**Bash:**
```bash
for i in {1..80}; do
  curl -s -o /dev/null -w "Req $i: HTTP %{http_code}\n" -X POST http://localhost/check \
    -H "Content-Type: application/json" \
    -d '{"clientId":"client-demo","apiTarget":"openai"}'
done
```
**PowerShell:**
```powershell
1..80 | ForEach-Object {
  $status = (Invoke-WebRequest -Method POST -Uri "http://localhost/check" -Headers @{"Content-Type"="application/json"} -Body '{"clientId":"client-demo","apiTarget":"openai"}' -UseBasicParsing -SkipHttpErrorCheck).StatusCode
  Write-Host "Req $($_): HTTP $status"
}
```
*Result*: You will see exactly 60 requests return `200` (allowed), and the remaining 20 return `429` (denied). It allows the maximum burst instantly.

**Test 2: GCRA (Smooth Pacing)**
1. Change `RATE_LIMIT_ALGORITHM` to `gcra`, set `GCRA_BURST_SIZE: 5` in `docker-compose.yml`, and run `docker compose up -d`.
2. Run the exact same loop again.
*Result*: You will see only ~6 to 8 requests return `200`, and the remaining 70+ return `429`. Because the limit is 60/min, GCRA enforces a strict pace of 1 request per second. It allows your burst capacity of 5, plus 1 or 2 as the clock ticks during the loop execution, but instantly protects the backend by denying the rest of the rapid burst.

---

## Stopping the Stack

```bash
# Stop all containers
docker compose down

# Stop and remove volumes (wipes DB data)
docker compose down -v
```
