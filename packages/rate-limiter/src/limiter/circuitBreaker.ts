/**
 * circuitBreaker.ts
 * =================
 * Wraps a rate-limit check call in an opossum circuit breaker.
 *
 * Works with any limiter that implements the ILimiter interface — currently
 * both SlidingWindowLimiter and GcraLimiter are supported.
 *
 * Circuit Breaker States:
 *   CLOSED  → normal operation; every call goes to Redis
 *   OPEN    → Redis is unhealthy; calls skip Redis and hit the fallback
 *   HALF-OPEN → probe state; one request is sent to Redis to test recovery
 *
 * Fail-Open Strategy (default):
 *   When the circuit is OPEN (Redis unreachable), we ALLOW traffic through.
 *   Rationale: it is better to serve potentially over-limit requests than to
 *   bring down all downstream microservices because our rate-limiter is broken.
 *   A WARN log + incident record is created so ops can react.
 *
 * Fail-Closed Override:
 *   Set FAIL_MODE=closed in env for clients where strict enforcement is required
 *   even at the cost of availability (e.g. financial transaction APIs).
 *
 * Thresholds:
 *   - Opens after 50% error rate over at least 5 calls within a 10s rolling window
 *   - Probes recovery after 10 seconds in OPEN state
 *   - Individual call timeout: 3 seconds (Redis should respond in < 5ms normally)
 */

import CircuitBreaker from 'opossum';
import type { CheckOptions, RateLimitResult } from './slidingWindow';
import { logger } from '../utils/logger';

// ---------------------------------------------------------------------------
// ILimiter — duck-typed interface satisfied by both SlidingWindowLimiter
// and GcraLimiter. The circuit breaker accepts either.
// ---------------------------------------------------------------------------
export interface ILimiter {
  check(opts: CheckOptions): Promise<RateLimitResult>;
}

// ---------------------------------------------------------------------------
// Fallback result — returned when circuit is OPEN
// ---------------------------------------------------------------------------
const FAIL_OPEN_RESULT: RateLimitResult = {
  allowed: true,
  remaining: -1,    // -1 signals "unknown — circuit open"
  limit: -1,
  retryAfterMs: 0,
  windowMs: 0,
};

const FAIL_CLOSED_RESULT: RateLimitResult = {
  allowed: false,
  remaining: 0,
  limit: -1,
  retryAfterMs: 5000, // tell caller to retry in 5s
  windowMs: 0,
};

// ---------------------------------------------------------------------------
// Factory: createRateLimiterBreaker
// ---------------------------------------------------------------------------

/**
 * Wraps `limiter.check()` in a circuit breaker with fail-open semantics.
 *
 * @param limiter - The SlidingWindowLimiter instance to protect
 * @param failMode - 'open' (allow on failure) | 'closed' (deny on failure)
 * @returns A circuit-broken async function matching the `check` signature
 */
export function createRateLimiterBreaker(
  limiter: ILimiter,
  failMode: 'open' | 'closed' = 'open',
): (opts: CheckOptions) => Promise<RateLimitResult> {

  // The protected action — what we wrap
  const action = (opts: CheckOptions): Promise<RateLimitResult> => limiter.check(opts);

  // opossum circuit breaker options
  const breaker = new CircuitBreaker(action, {
    // How long (ms) a single call may take before counting as a failure
    timeout: 3000,

    // What percentage of calls must fail to open the circuit
    // (evaluated over the rolling window below)
    errorThresholdPercentage: 50,

    // Minimum number of calls before the error percentage is evaluated.
    // Prevents premature tripping on cold-start jitter.
    volumeThreshold: 5,

    // How long (ms) the circuit stays OPEN before attempting a probe
    resetTimeout: 10_000,
  });

  // -------------------------------------------------------------------------
  // Fallback — invoked whenever the circuit is OPEN or the action throws
  // -------------------------------------------------------------------------
  breaker.fallback((_opts: CheckOptions, error?: Error): RateLimitResult => {
    logger.warn(
      `Rate-limit circuit breaker fallback triggered (fail-${failMode})`,
      {
        failMode,
        error: error?.message ?? 'circuit open',
        circuitState: breaker.status.stats,
      },
    );
    return failMode === 'open' ? FAIL_OPEN_RESULT : FAIL_CLOSED_RESULT;
  });

  // -------------------------------------------------------------------------
  // Event hooks for observability
  // -------------------------------------------------------------------------
  breaker.on('open', () => {
    logger.error(
      '🔴 Circuit OPENED — Redis is unhealthy. Rate limiter falling back to fail-open.',
      { stats: breaker.status.stats },
    );
  });

  breaker.on('halfOpen', () => {
    logger.warn('🟡 Circuit HALF-OPEN — probing Redis recovery');
  });

  breaker.on('close', () => {
    logger.info('🟢 Circuit CLOSED — Redis recovered. Normal operation resumed.');
  });

  breaker.on('reject', () => {
    // Called when a request is short-circuited (not sent to Redis) while OPEN
    logger.debug('Request short-circuited by open circuit');
  });

  breaker.on('timeout' as any, (...args: any[]) => {
    // The action arguments are passed in an array in opossum callbacks
    const clientId = args[2]?.[0]?.clientId;
    logger.warn('Redis call timed out (> 3000ms)', { clientId });
  });

  // -------------------------------------------------------------------------
  // Return the fire method (the circuit-breaker-wrapped action)
  // -------------------------------------------------------------------------
  return (opts: CheckOptions): Promise<RateLimitResult> => breaker.fire(opts);
}
