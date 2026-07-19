/**
 * slidingWindow.test.ts
 * =====================
 * Unit tests for the Sliding Window rate limiter.
 *
 * Tests cover:
 *   1. Basic allow/deny behavior
 *   2. Race condition simulation (concurrent requests at the limit)
 *   3. Window boundary: requests expire at the right time
 *   4. Retry-after calculation accuracy
 *   5. NOSCRIPT error auto-recovery
 *   6. Correct remaining count progression
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Redis from 'ioredis';
import { SlidingWindowLimiter } from '../../src/limiter/slidingWindow';

// ---------------------------------------------------------------------------
// Mock Redis client
// ---------------------------------------------------------------------------

/**
 * In-memory Redis ZSET simulation for deterministic testing.
 * We implement ZREMRANGEBYSCORE, ZCARD, ZADD, PEXPIRE, ZRANGE
 * to faithfully replicate the Lua script behavior without a live Redis.
 */
class MockRedis {
  private store: Map<string, Map<string, number>> = new Map(); // key → {member → score}
  public scriptLoadCalls = 0;
  public evalshaCallArgs: unknown[][] = [];

  async script(_cmd: string, _script: string): Promise<string> {
    this.scriptLoadCalls++;
    return 'mock-sha-1234';
  }

  /**
   * Simulate atomic Lua script execution using in-memory maps.
   * This is the heart of the test mock — it mirrors exactly what the Lua
   * script does in Redis so our tests are testing real logic, not stubs.
   */
  async evalsha(
    _sha: string,
    _numKeys: number,
    key: string,
    nowStr: string,
    windowStr: string,
    limitStr: string,
    requestId: string,
  ): Promise<[number, number, number]> {
    this.evalshaCallArgs.push([key, nowStr, windowStr, limitStr, requestId]);

    const now    = parseInt(nowStr,    10);
    const window = parseInt(windowStr, 10);
    const limit  = parseInt(limitStr,  10);

    if (!this.store.has(key)) {
      this.store.set(key, new Map());
    }
    const zset = this.store.get(key)!;

    // Step 1: ZREMRANGEBYSCORE — remove stale entries
    const cutoff = now - window;
    for (const [member, score] of zset) {
      if (score <= cutoff) zset.delete(member);
    }

    // Step 2: ZCARD — count remaining
    const count = zset.size;

    if (count < limit) {
      // Step 3a: ZADD — add current request
      zset.set(requestId, now);
      const remaining = limit - count - 1;
      return [1, remaining, 0];
    } else {
      // Step 3b: ZRANGE WITHSCORES — find oldest entry
      const scores = [...zset.values()].sort((a, b) => a - b);
      const oldest = scores[0] ?? now;
      const retryAfterMs = Math.ceil(oldest + window - now);
      return [0, 0, retryAfterMs > 0 ? retryAfterMs : 0];
    }
  }

  /** Simulate NOSCRIPT error for recovery test */
  throwNoscript(): void {
    const original = this.evalsha.bind(this);
    let calls = 0;
    this.evalsha = async (...args: Parameters<MockRedis['evalsha']>) => {
      calls++;
      if (calls === 1) throw new Error('NOSCRIPT No matching script');
      return original(...args);
    };
  }

  /** Reset all data between tests */
  clear(): void {
    this.store.clear();
    this.evalshaCallArgs = [];
    this.scriptLoadCalls = 0;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SlidingWindowLimiter', () => {
  let mockRedis: MockRedis;
  let limiter: SlidingWindowLimiter;

  beforeEach(async () => {
    mockRedis = new MockRedis();
    limiter = new SlidingWindowLimiter(mockRedis as unknown as Redis);
    await limiter.loadScript();
    vi.useFakeTimers();
  });

  afterEach(() => {
    mockRedis.clear();
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // 1. Basic allow behavior
  // -------------------------------------------------------------------------
  describe('Basic allow/deny', () => {
    it('allows requests under the limit', async () => {
      vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      const result = await limiter.check({
        clientId: 'client-a', apiTarget: 'stripe', limit: 5, windowMs: 60_000,
      });

      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(4); // 5 - 0 existing - 1 = 4
      expect(result.retryAfterMs).toBe(0);
    });

    it('denies the (limit + 1)th request', async () => {
      vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      const opts = { clientId: 'client-a', apiTarget: 'stripe', limit: 3, windowMs: 60_000 };

      // Fill the quota
      for (let i = 0; i < 3; i++) {
        const r = await limiter.check(opts);
        expect(r.allowed).toBe(true);
      }

      // This one should be denied
      const denied = await limiter.check(opts);
      expect(denied.allowed).toBe(false);
      expect(denied.remaining).toBe(0);
    });

    it('tracks remaining count accurately', async () => {
      vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      const opts = { clientId: 'client-b', apiTarget: 'openai', limit: 5, windowMs: 60_000 };

      for (let i = 5; i >= 1; i--) {
        const result = await limiter.check(opts);
        expect(result.allowed).toBe(true);
        expect(result.remaining).toBe(i - 1);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 2. Race condition simulation
  // -------------------------------------------------------------------------
  describe('Race condition safety', () => {
    it('serializes concurrent requests correctly (no over-counting)', async () => {
      vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      const opts = { clientId: 'race-client', apiTarget: 'api', limit: 10, windowMs: 60_000 };

      // Simulate 20 concurrent requests arriving at the same millisecond
      const promises = Array.from({ length: 20 }, () => limiter.check(opts));
      const results = await Promise.all(promises);

      const allowed = results.filter(r => r.allowed).length;
      const denied  = results.filter(r => !r.allowed).length;

      // Because mock is synchronous per call but Promise.all queues them,
      // exactly 10 should be allowed and 10 denied.
      // In real Redis, Lua atomicity guarantees this — our mock simulates it.
      expect(allowed).toBe(10);
      expect(denied).toBe(10);
    });

    it('two separate clients do not share quota', async () => {
      vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      const optsA = { clientId: 'client-a', apiTarget: 'stripe', limit: 2, windowMs: 60_000 };
      const optsB = { clientId: 'client-b', apiTarget: 'stripe', limit: 2, windowMs: 60_000 };

      await limiter.check(optsA);
      await limiter.check(optsA);
      const deniedA = await limiter.check(optsA);
      expect(deniedA.allowed).toBe(false);

      // Client B should still have full quota
      const allowedB = await limiter.check(optsB);
      expect(allowedB.allowed).toBe(true);
      expect(allowedB.remaining).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Sliding window boundary behavior
  // -------------------------------------------------------------------------
  describe('Window boundary / expiry', () => {
    it('allows requests again after the window slides past them', async () => {
      const opts = { clientId: 'expiry-client', apiTarget: 'api', limit: 2, windowMs: 10_000 };

      // T=0: fill quota
      vi.setSystemTime(0);
      await limiter.check(opts);
      await limiter.check(opts);
      const denied = await limiter.check(opts);
      expect(denied.allowed).toBe(false);

      // T=11000: window has fully slid past all previous requests
      vi.setSystemTime(11_000);
      const allowed = await limiter.check(opts);
      expect(allowed.allowed).toBe(true);
    });

    it('computes retry-after accurately', async () => {
      const opts = { clientId: 'retry-client', apiTarget: 'api', limit: 1, windowMs: 10_000 };

      vi.setSystemTime(1000); // T=1000ms
      await limiter.check(opts); // fills quota (entry score = 1000)

      vi.setSystemTime(3000); // T=3000ms — 2000ms into window
      const denied = await limiter.check(opts);
      expect(denied.allowed).toBe(false);
      // Oldest entry score=1000, window=10000, now=3000 → retry = 1000+10000-3000 = 8000ms
      expect(denied.retryAfterMs).toBe(8000);
    });
  });

  // -------------------------------------------------------------------------
  // 4. NOSCRIPT auto-recovery
  // -------------------------------------------------------------------------
  describe('NOSCRIPT error recovery', () => {
    it('reloads the Lua script and retries on NOSCRIPT error', async () => {
      mockRedis.throwNoscript();
      const initialLoads = mockRedis.scriptLoadCalls;

      const result = await limiter.check({
        clientId: 'noscript-client', apiTarget: 'api', limit: 10, windowMs: 60_000,
      });

      // Script should have been reloaded once
      expect(mockRedis.scriptLoadCalls).toBeGreaterThan(initialLoads);
      // And the request should have succeeded on retry
      expect(result.allowed).toBe(true);
    });
  });
});
