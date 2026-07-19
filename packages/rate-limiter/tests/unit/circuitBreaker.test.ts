/**
 * circuitBreaker.test.ts
 * ======================
 * Tests for the opossum circuit breaker wrapping the rate limiter.
 *
 * Covers:
 *   1. Normal operation (circuit closed) — passes through to limiter
 *   2. Fail-open: Redis errors trigger fallback → traffic allowed
 *   3. Fail-closed: Redis errors trigger fallback → traffic denied
 *   4. Circuit opens after error threshold is exceeded
 *   5. Fallback result has correct shape
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRateLimiterBreaker } from '../../src/limiter/circuitBreaker';
import type { SlidingWindowLimiter, RateLimitResult, CheckOptions } from '../../src/limiter/slidingWindow';

// ---------------------------------------------------------------------------
// Mock SlidingWindowLimiter
// ---------------------------------------------------------------------------

const makeOpts = (): CheckOptions => ({
  clientId: 'test-client',
  apiTarget: 'stripe',
  limit: 100,
  windowMs: 60_000,
});

const ALLOWED_RESULT: RateLimitResult = {
  allowed: true,
  remaining: 99,
  limit: 100,
  retryAfterMs: 0,
  windowMs: 60_000,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createRateLimiterBreaker', () => {
  // -------------------------------------------------------------------------
  // 1. Normal operation
  // -------------------------------------------------------------------------
  describe('Normal operation (circuit CLOSED)', () => {
    it('passes through and returns the limiter result', async () => {
      const mockLimiter = {
        check: vi.fn().mockResolvedValue(ALLOWED_RESULT),
        loadScript: vi.fn(),
      } as unknown as SlidingWindowLimiter;

      const check = createRateLimiterBreaker(mockLimiter, 'open');
      const result = await check(makeOpts());

      expect(mockLimiter.check).toHaveBeenCalledOnce();
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(99);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Fail-open strategy
  // -------------------------------------------------------------------------
  describe('Fail-open strategy', () => {
    it('returns allowed=true when the limiter throws (fail-open)', async () => {
      const mockLimiter = {
        check: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        loadScript: vi.fn(),
      } as unknown as SlidingWindowLimiter;

      const check = createRateLimiterBreaker(mockLimiter, 'open');

      // Need to exhaust volumeThreshold (5) to trip circuit, but fallback
      // is also invoked on individual call failures
      let result: RateLimitResult | null = null;
      for (let i = 0; i < 10; i++) {
        try {
          result = await check(makeOpts());
        } catch {
          // swallow
        }
      }

      // After circuit opens, fallback returns fail-open result
      expect(result?.allowed).toBe(true);
      expect(result?.remaining).toBe(-1); // sentinel: -1 = circuit open
    });
  });

  // -------------------------------------------------------------------------
  // 3. Fail-closed strategy
  // -------------------------------------------------------------------------
  describe('Fail-closed strategy', () => {
    it('returns allowed=false when the limiter throws (fail-closed)', async () => {
      const mockLimiter = {
        check: vi.fn().mockRejectedValue(new Error('Redis timeout')),
        loadScript: vi.fn(),
      } as unknown as SlidingWindowLimiter;

      const check = createRateLimiterBreaker(mockLimiter, 'closed');

      let result: RateLimitResult | null = null;
      for (let i = 0; i < 10; i++) {
        try {
          result = await check(makeOpts());
        } catch {
          // swallow
        }
      }

      // Fail-closed: deny when circuit opens
      expect(result?.allowed).toBe(false);
      expect(result?.remaining).toBe(0);
      expect(result?.retryAfterMs).toBeGreaterThan(0);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Fallback result shape
  // -------------------------------------------------------------------------
  describe('Fallback result shape', () => {
    it('fail-open fallback has correct sentinel values', async () => {
      const mockLimiter = {
        check: vi.fn().mockRejectedValue(new Error('timeout')),
        loadScript: vi.fn(),
      } as unknown as SlidingWindowLimiter;

      const check = createRateLimiterBreaker(mockLimiter, 'open');
      let result: RateLimitResult | undefined;
      for (let i = 0; i < 10; i++) {
        try { result = await check(makeOpts()); } catch { /* ignore */ }
      }

      expect(result).toMatchObject({
        allowed: true,
        remaining: -1,
        limit: -1,
        retryAfterMs: 0,
        windowMs: 0,
      });
    });

    it('fail-closed fallback has correct sentinel values', async () => {
      const mockLimiter = {
        check: vi.fn().mockRejectedValue(new Error('timeout')),
        loadScript: vi.fn(),
      } as unknown as SlidingWindowLimiter;

      const check = createRateLimiterBreaker(mockLimiter, 'closed');
      let result: RateLimitResult | undefined;
      for (let i = 0; i < 10; i++) {
        try { result = await check(makeOpts()); } catch { /* ignore */ }
      }

      expect(result).toMatchObject({
        allowed: false,
        remaining: 0,
        limit: -1,
        retryAfterMs: 5000,
      });
    });
  });
});
