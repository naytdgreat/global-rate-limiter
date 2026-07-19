/**
 * config.ts
 * =========
 * GET  /config/:clientId       — fetch a client's rate limit config
 * POST /config                 — upsert a client's rate limit config
 *
 * Protected by X-Admin-Token header (set via ADMIN_TOKEN env var).
 * In production, this route should be behind an internal-only ingress rule.
 */

import { Router, Request, Response } from 'express';
import type { ConfigStore } from '../limiter/configStore';
import { logger } from '../utils/logger';

export function createConfigRouter(configStore: ConfigStore): Router {
  const router = Router();
  const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'dev-admin-token';

  /** Simple token-based auth middleware for admin routes */
  const requireAdmin = (req: Request, res: Response, next: () => void): void => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  };

  /** GET /config/:clientId */
  router.get('/config/:clientId', requireAdmin, async (req: Request, res: Response): Promise<void> => {
    try {
      const config = await configStore.getClientConfig(req.params.clientId);
      res.json(config);
    } catch (err) {
      res.status(404).json({ error: String(err) });
    }
  });

  /** POST /config — create or update a client config */
  router.post('/config', requireAdmin, async (req: Request, res: Response): Promise<void> => {
    try {
      const { clientId, displayName, failMode, limits } = req.body;
      if (!clientId || !displayName || !limits) {
        res.status(400).json({ error: 'clientId, displayName, and limits are required' });
        return;
      }
      await configStore.upsertClientConfig({ clientId, displayName, failMode: failMode ?? 'open', limits });
      logger.info('Client config upserted via API', { clientId });
      res.status(200).json({ success: true, clientId });
    } catch (err) {
      logger.error('Failed to upsert config', { err });
      res.status(500).json({ error: String(err) });
    }
  });

  return router;
}
