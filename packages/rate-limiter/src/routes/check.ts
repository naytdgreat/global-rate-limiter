/**
 * check.ts
 * ========
 * POST /check — The core rate-limit check endpoint.
 *
 * Request body:
 *   {
 *     "clientId":  "client-a",       // who is making the request
 *     "apiTarget": "stripe"           // which 3rd-party API they're calling
 *   }
 *
 * Success response (200):
 *   {
 *     "allowed": true,
 *     "remaining": 42,
 *     "limit": 100,
 *     "windowMs": 60000,
 *     "requestId": "uuid"
 *   }
 *   Headers: X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset
 *
 * Rate-limited response (429):
 *   {
 *     "allowed": false,
 *     "remaining": 0,
 *     "retryAfterMs": 12345,
 *     "requestId": "uuid"
 *   }
 *   Headers: Retry-After (seconds), X-RateLimit-Limit
 *
 * Latency target: < 5ms P99 (typically < 2ms — one Redis round-trip + Lua)
 */

import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import type { ConfigStore } from '../limiter/configStore';
import type { LogProducer } from '../queue/logProducer';
import { logger } from '../utils/logger';

export function createCheckRouter(
  rateLimitCheck: (opts: { clientId: string; apiTarget: string; limit: number; windowMs: number }) => Promise<{
    allowed: boolean; remaining: number; limit: number; retryAfterMs: number; windowMs: number;
  }>,
  configStore: ConfigStore,
  logProducer: LogProducer,
  instanceId: string,
  algorithm: 'sliding_window' | 'gcra' = 'sliding_window',
): Router {
  const router = Router();

  router.post('/check', async (req: Request, res: Response): Promise<void> => {
    const startMs = Date.now();
    const requestId = (req.headers['x-request-id'] as string) || uuidv4();
    res.setHeader('X-Request-ID', requestId);
    // Advertise which algorithm evaluated this request
    res.setHeader('X-RateLimit-Algorithm', algorithm);

    // -------------------------------------------------------------------------
    // 1. Validate request body
    // -------------------------------------------------------------------------
    const { clientId, apiTarget } = req.body as { clientId?: string; apiTarget?: string };

    if (!clientId || typeof clientId !== 'string') {
      res.status(400).json({ error: 'Missing or invalid "clientId" in request body', requestId });
      return;
    }
    if (!apiTarget || typeof apiTarget !== 'string') {
      res.status(400).json({ error: 'Missing or invalid "apiTarget" in request body', requestId });
      return;
    }

    // -------------------------------------------------------------------------
    // 2. Fetch client config (from LRU cache — near-zero latency)
    // -------------------------------------------------------------------------
    let limitConfig: { limit: number; windowMs: number; failMode: 'open' | 'closed' };
    try {
      limitConfig = await configStore.getLimit(clientId, apiTarget);
    } catch (err) {
      logger.warn('Config lookup failed', { clientId, apiTarget, err });
      res.status(404).json({ error: `Unknown client or unconfigured API target`, requestId });
      return;
    }

    // -------------------------------------------------------------------------
    // 3. Execute rate-limit check (circuit-breaker-wrapped Redis Lua call)
    // -------------------------------------------------------------------------
    let result: { allowed: boolean; remaining: number; limit: number; retryAfterMs: number; windowMs: number };
    try {
      result = await rateLimitCheck({
        clientId,
        apiTarget,
        limit: limitConfig.limit,
        windowMs: limitConfig.windowMs,
      });
    } catch (err) {
      // This should rarely happen — the circuit breaker catches most failures.
      // If we get here, respond conservatively based on failMode.
      logger.error('Uncaught rate-limit check error', { clientId, apiTarget, err });
      if (limitConfig.failMode === 'closed') {
        res.status(503).json({ error: 'Rate limiter temporarily unavailable', requestId });
      } else {
        // Fail-open: allow the request through
        res.status(200).json({ allowed: true, remaining: -1, limit: -1, windowMs: 0, requestId, isFailOpen: true });
      }
      return;
    }

    // -------------------------------------------------------------------------
    // 4. Fire async log event (non-blocking — never awaited)
    // -------------------------------------------------------------------------
    const responseTimeMs = Date.now() - startMs;
    logProducer.log({
      clientId,
      apiTarget,
      allowed: result.allowed,
      remainingQuota: result.remaining,
      retryAfterMs: result.retryAfterMs,
      instanceId,
      requestId,
      responseTimeMs,
      timestamp: new Date().toISOString(),
    });

    // -------------------------------------------------------------------------
    // 5. Send response with standard rate-limit headers
    // -------------------------------------------------------------------------
    const resetEpochSec = Math.ceil((Date.now() + result.windowMs) / 1000);

    if (result.allowed) {
      res
        .status(200)
        .setHeader('X-RateLimit-Limit', result.limit)
        .setHeader('X-RateLimit-Remaining', result.remaining)
        .setHeader('X-RateLimit-Reset', resetEpochSec)
        .json({
          allowed: true,
          remaining: result.remaining,
          limit: result.limit,
          windowMs: result.windowMs,
          requestId,
        });
    } else {
      const retryAfterSec = Math.ceil(result.retryAfterMs / 1000);
      res
        .status(429)
        .setHeader('Retry-After', retryAfterSec)
        .setHeader('X-RateLimit-Limit', result.limit)
        .setHeader('X-RateLimit-Remaining', 0)
        .json({
          allowed: false,
          remaining: 0,
          limit: result.limit,
          retryAfterMs: result.retryAfterMs,
          message: `Rate limit exceeded. Retry after ${retryAfterSec}s.`,
          requestId,
        });
    }
  });

  return router;
}
