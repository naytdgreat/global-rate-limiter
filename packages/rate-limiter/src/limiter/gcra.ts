/**
 * gcra.ts
 * =======
 * Core rate-limiting logic using the Generic Cell Rate Algorithm (GCRA).
 *
 * Algorithm — "Virtual Scheduling" variant:
 *   Each client/target pair has a single Theoretical Arrival Time (TAT)
 *   stored as a Redis string. On every request:
 *     1. Read stored TAT (or 0 if key is new)
 *     2. Virtual TAT = max(stored TAT, now)          — can't schedule in the past
 *     3. new_TAT = virtual TAT + emission_interval   — next allowed "slot"
 *     4. distance = new_TAT - now                    — how far ahead is the new slot?
 *     5. If distance > burst_tolerance → DENY, retry_after = distance - burst_tolerance
 *        Else → ALLOW, persist new_TAT, return remaining burst capacity
 *
 * Key parameters:
 *   emission_interval  = windowMs / limit      (minimum ms between requests)
 *   burst_tolerance    = emission_interval * (1 + burstSize)
 *                        burstSize=0 → strict rate (one request per emission_interval)
 *                        burstSize=N → N extra back-to-back requests allowed before throttle
 *
 * Why GCRA over Sliding Window Log?
 *   - O(1) Redis storage: one STRING per client/target (vs. a ZSET with N members)
 *   - O(1) check: one GET + one SET, vs. ZREMRANGEBYSCORE + ZCARD + ZADD
 *   - Smoother enforcement: prevents thundering-herd bursting at window boundary
 *   - Precise retry-after: millisecond-accurate, not window-boundary-rounded
 *
 * Trade-off vs Sliding Window:
 *   GCRA with burstSize=0 enforces strict inter-request spacing.
 *   The Sliding Window Log allows any N requests within the rolling window
 *   without spacing constraints — more bursty but more intuitive for clients.
 *
 * Redis key format: "gcra:{clientId}:{apiTarget}"
 *   Using curly-brace hash tags ensures cluster-slot affinity if Redis Cluster is used.
 *
 * Atomicity:
 *   The GET + conditional SET is wrapped in a Lua script, so it's atomic —
 *   no concurrent request can observe a stale TAT between read and write.
 */

import Redis from 'ioredis';
import { logger } from '../utils/logger';
import type { CheckOptions, RateLimitResult } from './slidingWindow';

// Re-export types so circuit breaker can import from a single interface file
export type { CheckOptions, RateLimitResult };

// ---------------------------------------------------------------------------
// Lua Script
// ---------------------------------------------------------------------------
// Executes atomically inside Redis — no concurrent interleaving possible.
//
// KEYS[1]  = "gcra:{clientId}:{apiTarget}"
// ARGV[1]  = now in milliseconds (integer string)
// ARGV[2]  = emission_interval = windowMs / limit  (ms per request slot)
// ARGV[3]  = burst_tolerance = emission_interval * (1 + burstSize)
// ARGV[4]  = ttl in milliseconds (windowMs + 1000ms buffer)
//
// Returns: [allowed(0|1), remaining(int), retry_after_ms(int)]

const GCRA_LUA = `
local key               = KEYS[1]
local now               = tonumber(ARGV[1])
local emission_interval = tonumber(ARGV[2])
local burst_tolerance   = tonumber(ARGV[3])
local ttl               = tonumber(ARGV[4])

-- Step 1: Read the stored Theoretical Arrival Time (TAT).
-- If the key is new (first request or TTL expired), TAT = 0.
local stored = redis.call('GET', key)
local tat = stored and tonumber(stored) or 0

-- Step 2: Virtual scheduling — TAT cannot be in the past.
-- If the stored TAT is older than now, the client has "earned back" capacity.
tat = math.max(tat, now)

-- Step 3: When would this request's virtual slot end?
local new_tat = tat + emission_interval

-- Step 4: How far ahead of now is the new TAT?
-- This represents the "debt" accumulated by firing this request.
local distance = new_tat - now

-- Step 5: Decision branch.
if distance > burst_tolerance then
  -- Denied: request would push the TAT too far beyond the burst window.
  -- retry_after is how long the client must wait until it can fire again.
  local retry_after = math.ceil(distance - burst_tolerance)
  return {0, 0, retry_after}
end

-- Allowed: persist the new TAT with a TTL so inactive keys auto-expire.
redis.call('SET', key, tostring(new_tat), 'PX', ttl)

-- Remaining = how many more requests fit in the burst window right now.
-- (burst_tolerance - distance) is the remaining slack; divide by slot size.
local remaining = math.floor((burst_tolerance - distance) / emission_interval)
return {1, remaining, 0}
`;

// ---------------------------------------------------------------------------
// GcraLimiter
// ---------------------------------------------------------------------------

export class GcraLimiter {
  private redis: Redis;
  private scriptSha: string | null = null; // cached SHA for EVALSHA
  private readonly burstSize: number;

  /**
   * @param redisClient - ioredis instance
   * @param burstSize   - number of extra requests allowed above the steady rate.
   *                      0 = strict rate (one request per emission_interval).
   *                      N = N additional rapid-fire requests before throttle.
   */
  constructor(redisClient: Redis, burstSize = 0) {
    this.redis = redisClient;
    this.burstSize = Math.max(0, Math.floor(burstSize)); // must be non-negative integer
  }

  /**
   * Load the Lua script into Redis and cache the SHA.
   * Called once at startup; subsequent checks use EVALSHA (no re-transfer).
   */
  async loadScript(): Promise<void> {
    this.scriptSha = await this.redis.script('LOAD', GCRA_LUA) as string;
    logger.info('GCRA Lua script loaded into Redis', { sha: this.scriptSha, burstSize: this.burstSize });
  }

  /**
   * Check whether a request from `clientId` targeting `apiTarget` is within quota.
   *
   * @param opts - clientId, apiTarget, limit, windowMs
   * @returns RateLimitResult — always resolves; throws only on unexpected Redis errors
   */
  async check(opts: CheckOptions): Promise<RateLimitResult> {
    const { clientId, apiTarget, limit, windowMs } = opts;

    // Key format: "gcra:{clientId}:{apiTarget}"
    // Curly-brace hash tags ensure all keys for a client hash to the same
    // Redis Cluster slot — required for Lua multi-key scripts in cluster mode.
    const key = `gcra:{${clientId}}:${apiTarget}`;
    const now = Date.now();

    // Derived parameters
    // emission_interval: minimum time between consecutive requests (ms per slot)
    const emissionInterval = windowMs / limit;

    // burst_tolerance: maximum "debt" allowed before we reject.
    // burstSize=0 → tolerance = 1 slot (first request always allowed)
    // burstSize=N → tolerance = (N+1) slots (N extra rapid-fire requests)
    const burstTolerance = emissionInterval * (1 + this.burstSize);

    // TTL: key auto-expires if client is inactive for more than one full window
    const ttl = windowMs + 1000;

    const args = [
      String(now),
      String(emissionInterval),
      String(burstTolerance),
      String(ttl),
    ];

    let result: [number, number, number];
    try {
      if (this.scriptSha) {
        result = await this.redis.evalsha(this.scriptSha, 1, key, ...args) as [number, number, number];
      } else {
        // scriptSha not cached (e.g. first call before loadScript) — load and retry
        await this.loadScript();
        result = await this.redis.evalsha(this.scriptSha!, 1, key, ...args) as [number, number, number];
      }
    } catch (err: unknown) {
      // NOSCRIPT: Redis flushed its script cache — reload and retry once
      if (err instanceof Error && err.message.startsWith('NOSCRIPT')) {
        logger.warn('GCRA: NOSCRIPT error — reloading Lua script from source');
        await this.loadScript();
        result = await this.redis.evalsha(this.scriptSha!, 1, key, ...args) as [number, number, number];
      } else {
        throw err; // re-throw for circuit breaker to handle
      }
    }

    const [allowed, remaining, retryAfterMs] = result;

    return {
      allowed:      allowed === 1,
      remaining:    Number(remaining),
      limit,
      retryAfterMs: Number(retryAfterMs),
      windowMs,
    };
  }
}
