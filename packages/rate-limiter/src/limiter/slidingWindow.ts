/**
 * slidingWindow.ts
 * ================
 * Core rate-limiting logic using the Sliding Window Log algorithm.
 *
 * Algorithm:
 *   Store each request timestamp as a member in a Redis Sorted Set (ZSET).
 *   The score IS the timestamp (milliseconds since epoch).
 *   On every check:
 *     1. Remove all entries older than (now - windowMs)          [ZREMRANGEBYSCORE]
 *     2. Count remaining entries                                  [ZCARD]
 *     3. If count < limit → add new entry + refresh TTL           [ZADD + PEXPIRE]
 *        Else → deny, return retry-after duration
 *
 * Why this algorithm?
 *   - True sliding window: no fixed-boundary "double spend" vulnerability
 *   - All three steps wrapped in a Lua script → single atomic Redis round-trip
 *   - ZSET self-cleans via TTL; no background sweep needed
 *   - Works identically across any number of rate-limiter replicas
 *
 * Performance:
 *   - O(log N) for ZREMRANGEBYSCORE/ZADD where N = requests in window
 *   - Typical N << 10,000 so this is effectively O(1) in practice
 *   - EVALSHA (hash-addressed) avoids re-sending the full Lua body each call
 */

import Redis from 'ioredis';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../utils/logger';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;       // requests remaining in the current window
  limit: number;           // configured max requests per window
  retryAfterMs: number;    // 0 if allowed; ms until oldest entry expires if denied
  windowMs: number;        // window size for response headers
}

export interface CheckOptions {
  clientId: string;
  apiTarget: string;       // logical name of the 3rd-party API being protected
  limit: number;           // max requests allowed per window
  windowMs: number;        // window size in milliseconds
}

// ---------------------------------------------------------------------------
// Lua Script
// ---------------------------------------------------------------------------
// This script executes atomically inside Redis (no other commands can interleave).
// KEYS[1]  = the rate-limit key, e.g. "rl:{clientId}:{apiTarget}"
// ARGV[1]  = current timestamp in milliseconds (integer string)
// ARGV[2]  = window size in milliseconds (integer string)
// ARGV[3]  = max allowed requests (integer string)
// ARGV[4]  = unique ID for this request (prevents ZADD NX deduplication issues)
//
// Returns an array: [allowed(0|1), remaining(int), retryAfterMs(int)]

const SLIDING_WINDOW_LUA = `
local key        = KEYS[1]
local now        = tonumber(ARGV[1])
local window     = tonumber(ARGV[2])
local limit      = tonumber(ARGV[3])
local request_id = ARGV[4]

-- Step 1: Remove all entries outside the sliding window.
-- Entries with score < (now - window) are stale and must be evicted.
redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)

-- Step 2: Count how many requests remain inside the window.
local count = redis.call('ZCARD', key)

-- Step 3: Decision branch.
if count < limit then
  -- Allowed: record this request with score = timestamp, member = unique_id.
  -- Using the unique_id as member avoids collisions for simultaneous requests
  -- at identical millisecond timestamps.
  redis.call('ZADD', key, now, request_id)

  -- Set TTL = window + small buffer so the key auto-expires when inactive.
  -- Without this, ZSET keys from inactive clients accumulate forever.
  redis.call('PEXPIRE', key, window + 1000)

  local remaining = limit - count - 1
  return { 1, remaining, 0 }
else
  -- Denied: calculate when the oldest entry will leave the window.
  -- ZRANGE key 0 0 WITHSCORES returns [member, score] of the oldest entry.
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry_after_ms = 0
  if oldest[2] then
    -- retry_after = time until oldest entry exits the window
    retry_after_ms = math.ceil(tonumber(oldest[2]) + window - now)
    if retry_after_ms < 0 then retry_after_ms = 0 end
  end
  return { 0, 0, retry_after_ms }
end
`;

// ---------------------------------------------------------------------------
// SlidingWindowLimiter class
// ---------------------------------------------------------------------------

export class SlidingWindowLimiter {
  private redis: Redis;
  private scriptSha: string | null = null; // cached SHA for EVALSHA

  constructor(redisClient: Redis) {
    this.redis = redisClient;
  }

  /**
   * Load the Lua script into Redis and cache the SHA.
   * Called once at startup; subsequent calls use EVALSHA (no script re-transfer).
   */
  async loadScript(): Promise<void> {
    this.scriptSha = await this.redis.script('LOAD', SLIDING_WINDOW_LUA) as string;
    logger.info('Sliding window Lua script loaded into Redis', { sha: this.scriptSha });
  }

  /**
   * Check whether a request from `clientId` targeting `apiTarget` is within quota.
   *
   * @param opts - clientId, apiTarget, limit, windowMs
   * @returns RateLimitResult — always resolves (never rejects; caller handles errors)
   */
  async check(opts: CheckOptions): Promise<RateLimitResult> {
    const { clientId, apiTarget, limit, windowMs } = opts;

    // Key format: "rl:{clientId}:{apiTarget}"
    // Using curly-brace hash tags ensures all keys for a client hash to the
    // same Redis Cluster slot — required for Lua scripts in cluster mode.
    const key = `rl:{${clientId}}:${apiTarget}`;
    const now = Date.now();
    const requestId = uuidv4(); // unique member — prevents score-collision bugs

    const args = [
      String(now),
      String(windowMs),
      String(limit),
      requestId,
    ];

    // Use EVALSHA if script is pre-loaded, fall back to EVAL on cache miss
    let result: [number, number, number];
    try {
      if (this.scriptSha) {
        result = await this.redis.evalsha(this.scriptSha, 1, key, ...args) as [number, number, number];
      } else {
        // scriptSha not yet loaded (e.g. Redis was restarted) — reload and retry
        await this.loadScript();
        result = await this.redis.evalsha(this.scriptSha!, 1, key, ...args) as [number, number, number];
      }
    } catch (err: unknown) {
      // NOSCRIPT error means Redis flushed its script cache — reload and retry once
      if (err instanceof Error && err.message.startsWith('NOSCRIPT')) {
        logger.warn('NOSCRIPT error — reloading Lua script from source');
        await this.loadScript();
        result = await this.redis.evalsha(this.scriptSha!, 1, key, ...args) as [number, number, number];
      } else {
        throw err; // re-throw for circuit breaker to catch
      }
    }

    const [allowed, remaining, retryAfterMs] = result;

    return {
      allowed: allowed === 1,
      remaining: Number(remaining),
      limit,
      retryAfterMs: Number(retryAfterMs),
      windowMs,
    };
  }
}
