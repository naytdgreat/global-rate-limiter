/**
 * k6-load.js
 * ==========
 * k6 Load & Performance Test for the Global Rate Limiter Service.
 *
 * Test Scenarios:
 *   1. Baseline throughput — can we sustain 500 RPS under normal conditions?
 *   2. Burst test — 2000 concurrent VUs spiking to test circuit breaker behavior
 *   3. Rate-limit accuracy — verify exactly N/100 requests per client are allowed
 *   4. Latency — P95 check latency must be < 5ms (our SLA)
 *
 * Run:
 *   k6 run tests/load/k6-load.js
 *   k6 run --vus 200 --duration 60s tests/load/k6-load.js
 *
 * Environment:
 *   BASE_URL=http://localhost:80  (nginx load balancer, default)
 *   TARGET_CLIENT=client-a
 */

import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

// ---------------------------------------------------------------------------
// Custom metrics
// ---------------------------------------------------------------------------
const rateLimitedCount  = new Counter('rate_limited_requests');  // 429 responses
const allowedCount      = new Counter('allowed_requests');        // 200 responses
const errorCount        = new Counter('error_requests');          // 5xx responses
const checkLatency      = new Trend('check_latency_ms', true);    // true = native ms unit
const rateLimitAccuracy = new Rate('rate_limit_accuracy');        // 1 = correctly denied over limit

// ---------------------------------------------------------------------------
// Test configuration
// ---------------------------------------------------------------------------
const BASE_URL      = __ENV.BASE_URL      || 'http://localhost:80';
const TARGET_CLIENT = __ENV.TARGET_CLIENT || 'client-a';
const API_TOKEN     = __ENV.API_TOKEN     || 'dev-service-token';

export const options = {
  scenarios: {
    // Scenario 1: Sustained load — ramp to 500 VUs over 30s, hold for 60s
    sustained_load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '30s', target: 100 },  // ramp up
        { duration: '60s', target: 500 },  // sustain
        { duration: '10s', target: 0   },  // ramp down
      ],
      gracefulRampDown: '5s',
    },

    // Scenario 2: Burst spike — simulate 10 microservice instances suddenly firing
    burst_spike: {
      executor: 'constant-arrival-rate',
      rate: 2000,           // 2000 requests/second
      timeUnit: '1s',
      duration: '10s',
      preAllocatedVUs: 200,
      maxVUs: 500,
      startTime: '30s',     // start after sustained_load ramp-up
    },
  },

  // SLA thresholds — test fails if any are breached
  thresholds: {
    // P95 check latency must be under 5ms (our core SLA)
    'check_latency_ms{scenario:sustained_load}': ['p(95)<5'],

    // P99 check latency must be under 10ms even under burst
    'check_latency_ms{scenario:burst_spike}': ['p(99)<10'],

    // Overall HTTP failure rate < 1% (429 is NOT a failure — it's expected)
    http_req_failed: ['rate<0.01'],

    // Error rate (5xx) must be near zero
    error_requests: ['count<10'],
  },
};

// ---------------------------------------------------------------------------
// Default scenario function
// ---------------------------------------------------------------------------
export default function () {
  const headers = {
    'Content-Type': 'application/json',
    'X-Service-Token': API_TOKEN,
  };

  group('Rate Limit Check', () => {
    const payload = JSON.stringify({
      clientId: TARGET_CLIENT,
      apiTarget: 'stripe',
    });

    const startTime = Date.now();
    const res = http.post(`${BASE_URL}/check`, payload, { headers });
    const elapsed = Date.now() - startTime;

    checkLatency.add(elapsed);

    const isOk = check(res, {
      'status is 200 or 429': (r) => r.status === 200 || r.status === 429,
      'response has allowed field': (r) => {
        try {
          const body = JSON.parse(r.body);
          return typeof body.allowed === 'boolean';
        } catch {
          return false;
        }
      },
      'X-RateLimit-Limit header present': (r) =>
        r.headers['X-Ratelimit-Limit'] !== undefined || r.headers['X-RateLimit-Limit'] !== undefined,
    });

    if (res.status === 200) {
      allowedCount.add(1);
    } else if (res.status === 429) {
      rateLimitedCount.add(1);
      // Verify Retry-After header is present and valid
      check(res, {
        '429 has Retry-After header': (r) => r.headers['Retry-After'] !== undefined,
        '429 body has retryAfterMs': (r) => {
          try {
            const body = JSON.parse(r.body);
            return typeof body.retryAfterMs === 'number' && body.retryAfterMs > 0;
          } catch {
            return false;
          }
        },
      });
    } else if (res.status >= 500) {
      errorCount.add(1);
    }

    if (!isOk) {
      console.error(`Unexpected response: ${res.status} — ${res.body}`);
    }
  });

  // Small sleep to avoid spinning too aggressively in low-VU scenarios
  sleep(0.01);
}

// ---------------------------------------------------------------------------
// Rate-limit accuracy test (separate scenario via CLI override)
// ---------------------------------------------------------------------------
// Run with: k6 run --env SCENARIO=accuracy tests/load/k6-load.js
export function accuracy() {
  if (__ENV.SCENARIO !== 'accuracy') return;

  // Send exactly 110 requests for a client with 100 req/min limit
  // and verify exactly 100 were allowed and 10 were denied.
  const headers = { 'Content-Type': 'application/json' };
  let allowed = 0;
  let denied  = 0;

  for (let i = 0; i < 110; i++) {
    const res = http.post(`${BASE_URL}/check`, JSON.stringify({
      clientId: 'client-a',
      apiTarget: 'stripe',
    }), { headers });

    if (res.status === 200) allowed++;
    else if (res.status === 429) denied++;
  }

  check({ allowed, denied }, {
    'exactly 100 allowed':  ({ allowed }) => allowed === 100,
    'exactly 10 denied':    ({ denied  }) => denied  === 10,
  });

  rateLimitAccuracy.add(allowed === 100 && denied === 10 ? 1 : 0);
}
