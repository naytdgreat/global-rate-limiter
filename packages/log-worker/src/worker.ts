/**
 * worker.ts
 * =========
 * Bull consumer — drains the "rate-limit-logs" queue and bulk-inserts
 * log events into TimescaleDB.
 *
 * Processing strategy:
 *   - Concurrency: 5 (process up to 5 jobs in parallel)
 *   - Batching: jobs are processed individually but TimescaleWriter.bulkInsert
 *     is called with a micro-batch for efficiency (see batch accumulator below)
 *   - Failed jobs auto-retry with exponential backoff (configured by producer)
 *
 * Batching Pattern:
 *   We collect jobs arriving within a 500ms window into a micro-batch,
 *   then flush them as a single UNNEST INSERT. This means:
 *   - Under low load: rows flush within 500ms (acceptable analytics latency)
 *   - Under high load: rows batch up to 500 entries per flush (high throughput)
 */

import Bull from 'bull';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { TimescaleWriter, type RequestLogRow } from './db/timescale';
import { logger } from './utils/logger';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const REDIS_URL         = process.env.REDIS_URL         ?? 'redis://localhost:6379';
const DATABASE_URL      = process.env.DATABASE_URL       ?? 'postgresql://postgres:postgres@localhost:5432/ratelimiter';
const BATCH_SIZE        = parseInt(process.env.BATCH_SIZE        ?? '500', 10);
const FLUSH_INTERVAL_MS = parseInt(process.env.FLUSH_INTERVAL_MS ?? '500', 10);

// ---------------------------------------------------------------------------
// Log event type (matches LogProducer.LogEvent)
// ---------------------------------------------------------------------------
interface LogEvent {
  clientId: string;
  apiTarget: string;
  allowed: boolean;
  remainingQuota: number;
  retryAfterMs: number;
  instanceId: string;
  requestId: string;
  responseTimeMs?: number;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// Main worker bootstrap
// ---------------------------------------------------------------------------
async function startWorker(): Promise<void> {
  logger.info('🔧 Starting Log Worker...');

  // -------------------------------------------------------------------------
  // DB connection pool
  // -------------------------------------------------------------------------
  const pool = new Pool({
    connectionString: DATABASE_URL,
    max: 5,
    idleTimeoutMillis: 30_000,
  });

  // Explicit 'Error' type avoids TS7006 implicit-any warning
  pool.on('error', (err: Error) => logger.error('DB pool error', { err: err.message }));

  // Verify DB connectivity
  await pool.query('SELECT 1');
  logger.info('PostgreSQL connected');

  const writer = new TimescaleWriter(pool);

  // -------------------------------------------------------------------------
  // Redis connections for Bull
  // -------------------------------------------------------------------------
  const redisClient = new Redis(REDIS_URL);
  redisClient.on('error', (err: Error) => logger.error('Worker Redis error', { err: err.message }));

  // -------------------------------------------------------------------------
  // Micro-batch accumulator
  // Accumulates individual jobs and flushes them as a bulk INSERT.
  // -------------------------------------------------------------------------
  let batch: RequestLogRow[] = [];
  let flushTimer: NodeJS.Timeout | null = null;

  /**
   * Flush the current batch to TimescaleDB.
   * Resets the accumulator after writing.
   */
  const flushBatch = async (): Promise<void> => {
    if (batch.length === 0) return;
    const toFlush = batch.splice(0, batch.length); // atomic drain
    try {
      await writer.bulkInsert(toFlush);
      logger.info('✅ Flushed log batch to TimescaleDB', { count: toFlush.length });
    } catch (err) {
      logger.error('Failed to flush batch — data may be lost', {
        err: err instanceof Error ? err.message : String(err),
        count: toFlush.length,
      });
      // In production, consider a dead-letter queue or fallback storage here
    }
  };

  /** Schedule a periodic flush so batches don't sit too long */
  const scheduleFlush = (): void => {
    if (flushTimer) return; // already scheduled
    flushTimer = setTimeout(async () => {
      flushTimer = null;
      await flushBatch();
    }, FLUSH_INTERVAL_MS);
  };

  // -------------------------------------------------------------------------
  // Bull queue consumer
  // -------------------------------------------------------------------------
  const queue = new Bull<LogEvent>('rate-limit-logs', {
    createClient: (type) => {
      const bullOpts = { maxRetriesPerRequest: null, enableReadyCheck: false };
      switch (type) {
        case 'client':
        case 'subscriber':
        case 'bclient':
          return redisClient.duplicate(bullOpts);
        default:
          return redisClient.duplicate(bullOpts);
      }
    },
  });

  // Process jobs with concurrency 5
  queue.process(5, async (job) => {
    const event = job.data;

    // Normalize event to DB row
    const row: RequestLogRow = {
      clientId:       event.clientId,
      apiTarget:      event.apiTarget,
      allowed:        event.allowed,
      timestamp:      event.timestamp,
      responseTimeMs: event.responseTimeMs,
      remainingQuota: event.remainingQuota,
      instanceId:     event.instanceId,
      retryAfterMs:   event.retryAfterMs,
      requestId:      event.requestId,
    };

    batch.push(row);

    // If batch is full, flush immediately
    if (batch.length >= BATCH_SIZE) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      await flushBatch();
    } else {
      // Otherwise schedule a periodic flush
      scheduleFlush();
    }
  });

  queue.on('failed', (job, err: Error) => {
    logger.error('Log job failed', { jobId: String(job.id), err: err.message });
  });

  queue.on('error', (err: Error) => {
    logger.error('Bull queue error', { err: err.message });
  });

  logger.info('✅ Log Worker listening for jobs', {
    batchSize: BATCH_SIZE,
    flushIntervalMs: FLUSH_INTERVAL_MS,
  });

  // -------------------------------------------------------------------------
  // Graceful shutdown
  // -------------------------------------------------------------------------
  const shutdown = async (signal: string): Promise<void> => {
    logger.info('Shutdown signal received', { signal });
    await queue.close();
    if (flushTimer) { clearTimeout(flushTimer); }
    await flushBatch(); // flush any remaining rows
    await pool.end();
    await redisClient.quit();
    logger.info('Log worker shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

startWorker().catch((err) => {
  logger.error('Worker bootstrap failed', { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
