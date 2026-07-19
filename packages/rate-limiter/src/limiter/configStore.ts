/**
 * configStore.ts
 * ==============
 * Per-client rate limit configuration store with in-process LRU caching.
 *
 * Flow:
 *   1. On first check for a client, fetch config from PostgreSQL
 *   2. Cache the config in-process (LRU, 5-minute TTL)
 *   3. Subsequent checks for the same client are served from cache (< 0.1ms)
 *   4. A background refresh timer re-fetches changed configs every 30 seconds
 *
 * Why not just use Redis for config?
 *   Redis stores ZSET data (rate-limit state). Mixing config there adds
 *   coupling. The config is small, rarely changes, and benefits from
 *   in-process access (zero network hop).
 *
 * Per-target limits:
 *   A client may have different limits for different APIs:
 *   { "stripe": { limit: 200, windowMs: 60000 }, "*": { limit: 100, windowMs: 60000 } }
 *   The "*" key is the fallback for any unspecified API target.
 */

import { Pool } from 'pg';
import { LRUCache } from 'lru-cache';
import { logger } from '../utils/logger';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TargetLimit {
  limit: number;     // max requests per window
  windowMs: number;  // window duration in milliseconds
}

export interface ClientConfig {
  clientId: string;
  displayName: string;
  failMode: 'open' | 'closed';
  // Maps API target name → limit config. "*" is the wildcard/default.
  limits: Record<string, TargetLimit>;
}

// ---------------------------------------------------------------------------
// ConfigStore
// ---------------------------------------------------------------------------

export class ConfigStore {
  private db: Pool;
  private cache: LRUCache<string, ClientConfig>;
  private refreshInterval: NodeJS.Timeout | null = null;

  constructor(db: Pool) {
    this.db = db;

    // LRU cache: max 10,000 client entries, each TTL = 5 minutes
    this.cache = new LRUCache<string, ClientConfig>({
      max: 10_000,
      ttl: 5 * 60 * 1000, // 5 minutes in ms
    });
  }

  /**
   * Start periodic background refresh so config changes propagate
   * without waiting for cache expiry. Runs every 30 seconds.
   */
  startBackgroundRefresh(): void {
    this.refreshInterval = setInterval(async () => {
      try {
        // Fetch all currently-cached client IDs and refresh them
        const cachedIds = [...this.cache.keys()];
        if (cachedIds.length === 0) return;

        const rows = await this.fetchFromDb(cachedIds);
        for (const config of rows) {
          this.cache.set(config.clientId, config);
        }
        logger.debug('Config cache refreshed', { count: rows.length });
      } catch (err) {
        logger.error('Config background refresh failed', { err });
      }
    }, 30_000);
  }

  /**
   * Look up the rate-limit config for a given client and API target.
   * Returns the per-target limit if defined, otherwise the "*" wildcard.
   *
   * @throws Error if client is not found in the database
   */
  async getLimit(clientId: string, apiTarget: string): Promise<TargetLimit & { failMode: 'open' | 'closed' }> {
    const config = await this.getClientConfig(clientId);

    // Check for exact target match first, then wildcard
    const targetLimit = config.limits[apiTarget] ?? config.limits['*'];

    if (!targetLimit) {
      throw new Error(
        `No rate limit configured for client "${clientId}" on target "${apiTarget}" (no wildcard either)`,
      );
    }

    return { ...targetLimit, failMode: config.failMode };
  }

  /**
   * Fetch full client config, using cache when available.
   */
  async getClientConfig(clientId: string): Promise<ClientConfig> {
    const cached = this.cache.get(clientId);
    if (cached) return cached;

    // Cache miss — fetch from DB
    const [config] = await this.fetchFromDb([clientId]);
    if (!config) {
      throw new Error(`Unknown client: "${clientId}"`);
    }

    this.cache.set(clientId, config);
    return config;
  }

  /**
   * Fetch one or more client configs from PostgreSQL.
   */
  private async fetchFromDb(clientIds: string[]): Promise<ClientConfig[]> {
    const result = await this.db.query<{
      client_id: string;
      display_name: string;
      fail_mode: 'open' | 'closed';
      limits: Record<string, { limit: number; window_ms: number }>;
    }>(
      `SELECT client_id, display_name, fail_mode, limits
       FROM client_configs
       WHERE client_id = ANY($1)`,
      [clientIds],
    );

    return result.rows.map((row: any) => ({
      clientId: row.client_id,
      displayName: row.display_name,
      failMode: row.fail_mode,
      // Normalize DB column names: window_ms → windowMs
      limits: Object.fromEntries(
        Object.entries(row.limits).map(([target, cfg]: [string, any]) => [
          target,
          { limit: cfg.limit, windowMs: cfg.window_ms },
        ]),
      ),
    }));
  }

  /**
   * Upsert a client config (used by the /config admin route).
   */
  async upsertClientConfig(config: Omit<ClientConfig, 'displayName'> & { displayName: string }): Promise<void> {
    // Convert camelCase limits back to DB snake_case
    const dbLimits = Object.fromEntries(
      Object.entries(config.limits).map(([target, l]) => [
        target,
        { limit: l.limit, window_ms: l.windowMs },
      ]),
    );

    await this.db.query(
      `INSERT INTO client_configs (client_id, display_name, fail_mode, limits, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (client_id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         fail_mode    = EXCLUDED.fail_mode,
         limits       = EXCLUDED.limits,
         updated_at   = NOW()`,
      [config.clientId, config.displayName, config.failMode, JSON.stringify(dbLimits)],
    );

    // Invalidate cache entry so next request re-fetches fresh data
    this.cache.delete(config.clientId);
    logger.info('Client config upserted and cache invalidated', { clientId: config.clientId });
  }

  /**
   * Cleanup — clear the background refresh timer on shutdown.
   */
  destroy(): void {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
  }
}
