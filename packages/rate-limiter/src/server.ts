/**
 * server.ts
 * =========
 * Entry point for the Rate Limiter Service.
 *
 * Bootstraps:
 *   1. Redis connection (ioredis) with reconnect strategy
 *   2. PostgreSQL pool for config lookups
 *   3. Rate limiter (SlidingWindowLimiter or GcraLimiter — see RATE_LIMIT_ALGORITHM)
 *   4. CircuitBreaker wrapping the limiter (fail-open by default)
 *   5. ConfigStore with LRU cache + background refresh
 *   6. LogProducer (Bull queue connected to Redis)
 *   7. Express HTTP server with all routes mounted
 *   8. Graceful shutdown handlers (SIGTERM/SIGINT)
 */

import express from 'express';
import os from 'os';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { SlidingWindowLimiter } from './limiter/slidingWindow';
import { GcraLimiter } from './limiter/gcra';
import { createRateLimiterBreaker } from './limiter/circuitBreaker';
import { ConfigStore } from './limiter/configStore';
import { LogProducer } from './queue/logProducer';
import { createCheckRouter } from './routes/check';
import { createConfigRouter } from './routes/config';
import { createHealthRouter } from './routes/health';
import { logger } from './utils/logger';

// ---------------------------------------------------------------------------
// Configuration (from environment variables)
// ---------------------------------------------------------------------------
const PORT        = parseInt(process.env.PORT ?? '3000', 10);
const REDIS_URL   = process.env.REDIS_URL ?? 'redis://localhost:6379';
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/ratelimiter';
const FAIL_MODE   = (process.env.FAIL_MODE ?? 'open') as 'open' | 'closed';

// Algorithm selection: 'sliding_window' (default) | 'gcra'
const RATE_LIMIT_ALGORITHM = (process.env.RATE_LIMIT_ALGORITHM ?? 'sliding_window') as 'sliding_window' | 'gcra';

// GCRA burst size: extra requests allowed above the steady emission rate.
// 0 = strict (one request per emission_interval); N = N additional rapid-fire requests.
const GCRA_BURST_SIZE = parseInt(process.env.GCRA_BURST_SIZE ?? '0', 10);

// Unique identifier for this instance (used in logs and analytics)
const INSTANCE_ID = process.env.INSTANCE_ID ?? `${os.hostname()}-${process.pid}`;

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function bootstrap(): Promise<void> {
  logger.info('🚀 Starting Global Rate Limiter Service', { instanceId: INSTANCE_ID, port: PORT });

  // -----------------------------------------------------------------------
  // 1. Redis connection
  // -----------------------------------------------------------------------
  const redisClient = new Redis(REDIS_URL, {
    // Reconnect strategy: exponential backoff capped at 30s
    retryStrategy(times) {
      const delay = Math.min(times * 200, 30_000);
      logger.warn('Redis connection retry', { times, delay });
      return delay;
    },
    lazyConnect: false,
    maxRetriesPerRequest: 1,  // fail fast so circuit breaker can react
    enableReadyCheck: true,
  });

  redisClient.on('connect',      () => logger.info('Redis connected'));
  redisClient.on('ready',        () => logger.info('Redis ready'));
  redisClient.on('error',   (err: Error) => logger.error('Redis error', { err: err.message }));
  redisClient.on('close',        () => logger.warn('Redis connection closed'));
  redisClient.on('reconnecting', () => logger.warn('Redis reconnecting...'));

  // -----------------------------------------------------------------------
  // 2. PostgreSQL connection pool
  // -----------------------------------------------------------------------
  const dbPool = new Pool({
    connectionString: DATABASE_URL,
    max: 20,             // max pool size
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  dbPool.on('error', (err: Error) => logger.error('Unexpected DB pool error', { err: err.message }));

  // Verify DB connectivity on startup
  try {
    const { rows } = await dbPool.query('SELECT NOW() AS now');
    logger.info('PostgreSQL connected', { dbTime: rows[0].now });
  } catch (err) {
    logger.error('Failed to connect to PostgreSQL — check DATABASE_URL', { err });
    process.exit(1);
  }

  // -----------------------------------------------------------------------
  // 3. Initialize rate limiter & pre-load Lua script
  // -----------------------------------------------------------------------
  let limiter: SlidingWindowLimiter | GcraLimiter;

  if (RATE_LIMIT_ALGORITHM === 'gcra') {
    logger.info('Using GCRA rate limiting algorithm', { burstSize: GCRA_BURST_SIZE });
    limiter = new GcraLimiter(redisClient, GCRA_BURST_SIZE);
  } else {
    logger.info('Using Sliding Window Log rate limiting algorithm');
    limiter = new SlidingWindowLimiter(redisClient);
  }

  await limiter.loadScript();

  // -----------------------------------------------------------------------
  // 4. Wrap limiter in circuit breaker
  // -----------------------------------------------------------------------
  const rateLimitCheck = createRateLimiterBreaker(limiter, FAIL_MODE);

  // -----------------------------------------------------------------------
  // 5. Config store
  // -----------------------------------------------------------------------
  const configStore = new ConfigStore(dbPool);
  configStore.startBackgroundRefresh();

  // -----------------------------------------------------------------------
  // 6. Log producer
  // -----------------------------------------------------------------------
  const logProducer = new LogProducer(redisClient);

  // -----------------------------------------------------------------------
  // 7. Express app
  // -----------------------------------------------------------------------
  const app = express();
  app.use(express.json());

  // Mount routes
  app.use(createCheckRouter(rateLimitCheck, configStore, logProducer, INSTANCE_ID, RATE_LIMIT_ALGORITHM));
  app.use(createConfigRouter(configStore));
  app.use(createHealthRouter(redisClient));

  // 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: 'Route not found' });
  });

  // -----------------------------------------------------------------------
  // 8. Start HTTP server
  // -----------------------------------------------------------------------
  const server = app.listen(PORT, () => {
    logger.info(`✅ Rate Limiter Service listening`, { port: PORT, instanceId: INSTANCE_ID });
  });

  // -----------------------------------------------------------------------
  // 9. Graceful shutdown
  // -----------------------------------------------------------------------
  const shutdown = async (signal: string): Promise<void> => {
    logger.info('Shutdown signal received. Draining...', { signal });

    // Stop accepting new connections
    server.close(async () => {
      logger.info('HTTP server closed');

      await logProducer.close();
      logger.info('Bull queue closed');

      await redisClient.quit();
      logger.info('Redis connection closed');

      await dbPool.end();
      logger.info('DB pool closed');

      configStore.destroy();
      logger.info('Config store destroyed');

      logger.info('Graceful shutdown complete. Bye 👋');
      process.exit(0);
    });

    // Force exit after 10s if drain is stuck
    setTimeout(() => {
      logger.error('Forced shutdown after timeout');
      process.exit(1);
    }, 10_000);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  logger.error('Bootstrap failed', { err });
  process.exit(1);
});
