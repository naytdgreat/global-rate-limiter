/**
 * gcra.test.ts
 * ============
 * Unit tests for the Generic Cell Rate Algorithm (GCRA) rate limiter.
 *
 * Tests cover:
 *   1. Basic allow on first request
 *   2. Basic deny when rate exceeded (no burst)
 *   3. Steady-state allow: requests spaced correctly are all allowed
 *   4. Burst=0: back-to-back requests beyond the first are denied
 *   5. Burst=N: N+1 rapid-fire requests allowed, then denied
 *   6. Race condition: 20 concurrent requests at limit=10 → exactly 10 allowed
 *   7. Two separate clients do not share quota
 *   8. retry_after accuracy (ms until next allowed request)
 *   9. TAT resets after TTL expiry (fresh quota for inactive clients)
 *  10. NOSCRIPT error auto-recovery
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Redis from 'ioredis';
import { GcraLimiter } from '../../src/limiter/gcra';

// ---------------------------------------------------------------------------
// Mock Redis client
// ---------------------------------------------------------------------------

/**
 * In-memory GCRA simulation for deterministic, offline testing.
 *
 * We implement the same GET + conditional SET logic that the Lua script
 * executes in Redis so our tests verify real algorithm behavior, not stubs.
 *
 * State: a simple Map<key, tat_ms> (TAT per rate-limit key).
 */
class MockRedis {
  private store: Map<string, number> = new Map(); // key → TAT in ms
  public scriptLoadCalls = 0;

  async script(_cmd: string, _script: string): Promise<string> {
    this.scriptLoadCalls++;
    return 'mock-gcra-sha-5678';
  }

  /**
   * Simulate the GCRA Lua script atomically.
   * Arguments mirror the Lua ARGV layout:
   *   ARGV[1] = now
   *   ARGV[2] = emission_interval
   *   ARGV[3] = burst_tolerance
   *   ARGV[4] = ttl (ignored in mock — no real expiry)
   */
  async evalsha(
    _sha: string,
    _numKeys: number,
    key: string,
    nowStr: string,
    emissionStr: string,
    burstToleranceStr: string,
    _ttl: string,
  ): Promise<[number, number, number]> {
    const now             = parseFloat(nowStr);
    const emissionInterval = parseFloat(emissionStr);
    const burstTolerance  = parseFloat(burstToleranceStr);

    // Step 1: read stored TAT (0 if key is new / expired)
    const storedTat = this.store.get(key) ?? 0;

    // Step 2: virtual scheduling — TAT can't be in the past
    const tat = Math.max(storedTat, now);

    // Step 3: new TAT after accepting this request
    const newTat = tat + emissionInterval;

    // Step 4: distance = how far ahead of now is the new TAT?
    const distance = newTat - now;

    // Step 5: decision
    if (distance > burstTolerance) {
      const retryAfter = Math.ceil(distance - burstTolerance);
      return [0, 0, retryAfter];
    }

    // Allow: persist new TAT
    this.store.set(key, newTat);

    const remaining = Math.floor((burstTolerance - distance) / emissionInterval);
    return [1, remaining, 0];
  }

  /** Simulate NOSCRIPT error on first evalsha call, then succeed */
  throwNoscriptOnce(): void {
    const original = this.evalsha.bind(this);
    let called = false;
    this.evalsha = async (...args: Parameters<MockRedis['evalsha']>) => {
      if (!called) {
        called = true;
        throw new Error('NOSCRIPT No matching script. Please use EVAL.');
      }
      return original(...args);
    };
  }

  /** Simulate TAT key expiry (client went quiet — fresh quota) */
  expireKey(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
    this.scriptLoadCalls = 0;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a GcraLimiter wired to the mock Redis */
function makeLimiter(mock: MockRedis, burstSize = 0): GcraLimiter {
  return new GcraLimiter(mock as unknown as Redis, burstSize);
}

/** Standard check options shorthand */
const opts = (overrides?: Partial<Parameters<GcraLimiter['check']>[0]>) => ({
  clientId:  'client-a',
  apiTarget: 'stripe',
  limit:     10,
  windowMs:  60_000,
  ...overrides,
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GcraLimiter', () => {
  let mock: MockRedis;
  let limiter: GcraLimiter;

  beforeEach(async () => {
    mock = new MockRedis();
    limiter = makeLimiter(mock, 0);
    await limiter.loadScript();
    vi.useFakeTimers();
  });

  afterEach(() => {
    mock.clear();
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // 1. Basic allow on first request
  // -------------------------------------------------------------------------
  describe('Basic allow', () => {
    it('allows the very first request for a new client', async () => {
      vi.setSystemTime(1000);
      const result = await limiter.check(opts());

      expect(result.allowed).toBe(true);
      expect(result.retryAfterMs).toBe(0);
    });

    it('returns the correct limit and windowMs in result', async () => {
      vi.setSystemTime(1000);
      const result = await limiter.check(opts({ limit: 5, windowMs: 30_000 }));

      expect(result.limit).toBe(5);
      expect(result.windowMs).toBe(30_000);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Basic deny when emission interval not elapsed (burstSize=0)
  // -------------------------------------------------------------------------
  describe('Basic deny — burstSize=0', () => {
    it('denies a second immediate request when burstSize=0', async () => {
      vi.setSystemTime(1000);

      const first = await limiter.check(opts({ limit: 10, windowMs: 60_000 }));
      expect(first.allowed).toBe(true);

      // Immediately after — no time elapsed, emission_interval = 6000ms
      const second = await limiter.check(opts({ limit: 10, windowMs: 60_000 }));
      expect(second.allowed).toBe(false);
      expect(second.retryAfterMs).toBeGreaterThan(0);
    });

    it('provides a positive retry_after when denied', async () => {
      vi.setSystemTime(5000);
      // limit=1 → emission_interval = 60000ms, burst_tolerance = 60000ms
      await limiter.check(opts({ limit: 1, windowMs: 60_000 }));
      vi.setSystemTime(10_000); // 5s later — still within the 60s window
      const denied = await limiter.check(opts({ limit: 1, windowMs: 60_000 }));

      expect(denied.allowed).toBe(false);
      // emission_interval=60000, TAT after first=5000+60000=65000
      // distance at t=10000: new_TAT-now = 65000+60000-10000=115000? No wait...
      // Let me recalculate: first request at t=5000, TAT stored = 5000+60000=65000
      // Second request at t=10000: tat=max(65000,10000)=65000, newTAT=65000+60000=125000
      // distance=125000-10000=115000, burstTolerance=60000, 115000>60000 → deny
      // retryAfter = ceil(115000-60000) = 55000
      expect(denied.retryAfterMs).toBeCloseTo(55_000, -2); // ±100ms
    });
  });

  // -------------------------------------------------------------------------
  // 3. Steady-state allow: requests spaced >= emission_interval all pass
  // -------------------------------------------------------------------------
  describe('Steady-state spacing', () => {
    it('allows requests spaced exactly at the emission interval', async () => {
      // emission_interval = 60000 / 5 = 12000ms
      const o = opts({ limit: 5, windowMs: 60_000 });

      for (let i = 0; i < 5; i++) {
        vi.setSystemTime(i * 12_000);
        const result = await limiter.check(o);
        expect(result.allowed).toBe(true);
      }
    });

    it('allows a new request after the retry window has elapsed', async () => {
      const o = opts({ limit: 1, windowMs: 10_000 }); // emission_interval = 10000ms

      vi.setSystemTime(0);
      const first = await limiter.check(o);
      expect(first.allowed).toBe(true);

      vi.setSystemTime(10_001); // just past one emission_interval
      const second = await limiter.check(o);
      expect(second.allowed).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Burst=N: N+1 rapid-fire requests allowed, then denied
  // -------------------------------------------------------------------------
  describe('Burst capacity', () => {
    it('allows burstSize+1 rapid-fire requests, then denies', async () => {
      const burstSize = 4;
      const burstLimiter = makeLimiter(mock, burstSize);
      await burstLimiter.loadScript();

      vi.setSystemTime(0);
      const o = opts({ limit: 10, windowMs: 60_000 }); // emission_interval = 6000ms
      // burst_tolerance = 6000 * (1+4) = 30000ms

      // Should allow burstSize+1 = 5 rapid requests at t=0
      const results: boolean[] = [];
      for (let i = 0; i < 6; i++) {
        const r = await burstLimiter.check(o);
        results.push(r.allowed);
      }

      const allowed = results.filter(Boolean).length;
      const denied  = results.filter(b => !b).length;

      expect(allowed).toBe(5); // burstSize+1
      expect(denied).toBe(1);
    });

    it('remaining decreases correctly within burst window', async () => {
      const burstLimiter = makeLimiter(mock, 2); // burst=2 → 3 rapid allowed
      await burstLimiter.loadScript();

      vi.setSystemTime(0);
      const o = opts({ limit: 10, windowMs: 60_000 }); // emission_interval=6000, burstTol=18000

      const r1 = await burstLimiter.check(o); // distance=6000, remaining=(18000-6000)/6000=2
      const r2 = await burstLimiter.check(o); // TAT=12000,newTAT=18000,dist=18000,remaining=(18000-18000)/6000=0
      const r3 = await burstLimiter.check(o); // TAT=18000,newTAT=24000,dist=24000-0=24000>18000 → deny? No: TAT=max(12000,0)=12000
      // r3: TAT=max(12000,0)=12000, newTAT=18000, dist=18000, remaining=(18000-18000)/6000=0, allowed since dist<=burstTol
      const r4 = await burstLimiter.check(o); // TAT=18000,newTAT=24000,dist=24000>18000 → deny

      expect(r1.allowed).toBe(true);
      expect(r1.remaining).toBe(2);
      expect(r2.allowed).toBe(true);
      expect(r2.remaining).toBe(1);
      expect(r3.allowed).toBe(true);
      expect(r3.remaining).toBe(0);
      expect(r4.allowed).toBe(false);


    });
  });

  // -------------------------------------------------------------------------
  // 5. Race condition: 20 concurrent at limit=10 → exactly 10 allowed
  // -------------------------------------------------------------------------
  describe('Race condition safety', () => {
    it('serializes 20 concurrent requests correctly at limit=10', async () => {
      // burstSize=9 → 10 rapid-fire allowed (burstTol=10*emissionInterval)
      const raceLimiter = makeLimiter(mock, 9);
      await raceLimiter.loadScript();

      vi.setSystemTime(0);
      // emission_interval = 60000/10 = 6000ms, burstTol = 60000ms
      const o = opts({ clientId: 'race-client', limit: 10, windowMs: 60_000 });

      const promises = Array.from({ length: 20 }, () => raceLimiter.check(o));
      const results  = await Promise.all(promises);

      const allowed = results.filter(r => r.allowed).length;
      const denied  = results.filter(r => !r.allowed).length;

      expect(allowed).toBe(10);
      expect(denied).toBe(10);
    });

    it('two clients do not share quota', async () => {
      vi.setSystemTime(0);
      const aLimiter = makeLimiter(mock, 0);
      await aLimiter.loadScript();

      const oA = opts({ clientId: 'client-a', limit: 1, windowMs: 60_000 });
      const oB = opts({ clientId: 'client-b', limit: 1, windowMs: 60_000 });

      // Exhaust client-a's quota
      const firstA = await aLimiter.check(oA);
      expect(firstA.allowed).toBe(true);

      const secondA = await aLimiter.check(oA);
      expect(secondA.allowed).toBe(false);

      // Client-b is unaffected
      const firstB = await aLimiter.check(oB);
      expect(firstB.allowed).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 6. retry_after accuracy
  // -------------------------------------------------------------------------
  describe('retry_after accuracy', () => {
    it('calculates retry_after as ceil(distance - burstTolerance)', async () => {
      // limit=1, windowMs=10000 → emission_interval=10000, burstTol=10000 (burstSize=0)
      const o = opts({ limit: 1, windowMs: 10_000 });

      vi.setSystemTime(1000); // t=1000
      await limiter.check(o); // TAT stored = 1000+10000 = 11000

      vi.setSystemTime(3000); // t=3000
      const denied = await limiter.check(o);
      // tat=max(11000,3000)=11000, newTAT=11000+10000=21000
      // distance=21000-3000=18000, burstTol=10000
      // retryAfter=ceil(18000-10000)=8000
      expect(denied.allowed).toBe(false);
      expect(denied.retryAfterMs).toBe(8000);
    });
  });

  // -------------------------------------------------------------------------
  // 7. TAT expiry — inactive client gets fresh quota
  // -------------------------------------------------------------------------
  describe('Key expiry / TAT reset', () => {
    it('allows a request after the TAT key is expired (client inactive)', async () => {
      vi.setSystemTime(0);
      const o = opts({ limit: 1, windowMs: 10_000 });

      // Fill quota
      const first = await limiter.check(o);
      expect(first.allowed).toBe(true);

      // Simulate key TTL expiry (client was quiet for a full window)
      const gcraKey = `gcra:{client-a}:stripe`;
      mock.expireKey(gcraKey);

      // After expiry, client should get a fresh allow
      vi.setSystemTime(20_000);
      const afterExpiry = await limiter.check(o);
      expect(afterExpiry.allowed).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 8. NOSCRIPT auto-recovery
  // -------------------------------------------------------------------------
  describe('NOSCRIPT error recovery', () => {
    it('reloads the Lua script and retries on NOSCRIPT error', async () => {
      mock.throwNoscriptOnce();
      const initialLoads = mock.scriptLoadCalls;

      const result = await limiter.check(opts());

      // Script should have been reloaded once more
      expect(mock.scriptLoadCalls).toBeGreaterThan(initialLoads);
      // Request should have succeeded on retry
      expect(result.allowed).toBe(true);
    });
  });
});
