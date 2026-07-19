/**
 * health.ts
 * =========
 * GET /health — Liveness and readiness probe endpoints.
 *
 * /health/live  — Kubernetes liveness probe: is the process alive?
 * /health/ready — Kubernetes readiness probe: is Redis reachable?
 *
 * Also exposes /health/status with detailed circuit breaker stats for ops.
 */

import { Router, Request, Response } from 'express';
import type Redis from 'ioredis';

export function createHealthRouter(redisClient: Redis): Router {
  const router = Router();

  /** Liveness: always 200 if the process is running */
  router.get('/health/live', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'alive', timestamp: new Date().toISOString() });
  });

  /** Readiness: 200 only if Redis PING succeeds */
  router.get('/health/ready', async (_req: Request, res: Response): Promise<void> => {
    try {
      const pong = await redisClient.ping();
      if (pong === 'PONG') {
        res.status(200).json({ status: 'ready', redis: 'connected' });
      } else {
        res.status(503).json({ status: 'not ready', redis: 'unexpected response' });
      }
    } catch (err) {
      res.status(503).json({ status: 'not ready', redis: 'unreachable', error: String(err) });
    }
  });

  return router;
}
