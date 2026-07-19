/**
 * logProducer.ts
 * ==============
 * Fire-and-forget analytics log producer using Bull queue.
 *
 * The rate-limit hot path MUST NOT wait for DB writes.
 * Instead, we push a lightweight log event into a Bull queue (backed by Redis)
 * in < 0.1ms. A separate log-worker process drains the queue asynchronously
 * and bulk-inserts into TimescaleDB.
 *
 * Queue config:
 *   - removeOnComplete: 100 — keep last 100 completed jobs for debugging
 *   - removeOnFail: 500      — keep failures for audit/replay
 *   - attempts: 3            — auto-retry failed DB writes up to 3 times
 *   - backoff: exponential   — back off 2s, 4s, 8s between retries
 */

import Queue from 'bull';
import type Redis from 'ioredis';
import { logger } from '../utils/logger';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LogEvent {
  clientId: string;
  apiTarget: string;
  allowed: boolean;
  remainingQuota: number;
  retryAfterMs: number;
  instanceId: string;         // hostname/container ID of the limiter that handled it
  requestId: string;          // propagated X-Request-ID header
  responseTimeMs?: number;    // optional upstream response time (future: proxy mode)
  timestamp: string;          // ISO 8601 — set at check time, not at worker processing time
}

// ---------------------------------------------------------------------------
// LogProducer
// ---------------------------------------------------------------------------

export class LogProducer {
  private queue: Queue.Queue<LogEvent>;

  constructor(redisClient: Redis) {
    // Bull accepts ioredis client or connection options.
    // Using createClient factory to reuse the existing connection pool.
    this.queue = new Queue<LogEvent>('rate-limit-logs', {
      createClient: (type) => {
        // Bull requires 3 separate Redis connections: subscriber, client, bclient.
        // We duplicate the existing client to avoid connection sharing issues,
        // and override options that Bull explicitly forbids.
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
      defaultJobOptions: {
        removeOnComplete: 100,  // keep last 100 completed jobs
        removeOnFail: 500,      // keep last 500 failed jobs for analysis
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 2000, // 2s → 4s → 8s
        },
      },
    });

    // Log queue errors but never let them propagate to the hot path
    this.queue.on('error', (err) => {
      logger.error('Bull queue error in log producer', { err });
    });
  }

  /**
   * Enqueue a log event. Returns immediately — does NOT await the job.
   * Any queue errors are caught and logged; they never affect the caller.
   *
   * @param event - The log event to enqueue
   */
  log(event: LogEvent): void {
    // Use setImmediate to yield the event loop before enqueue,
    // ensuring this never adds latency to the HTTP response path.
    setImmediate(() => {
      this.queue.add(event).catch((err) => {
        // Log failure but do NOT throw — analytics loss is acceptable;
        // blocking the rate-limit check is not.
        logger.error('Failed to enqueue log event', { err, clientId: event.clientId });
      });
    });
  }

  /**
   * Graceful shutdown — drain the queue before closing.
   */
  async close(): Promise<void> {
    await this.queue.close();
  }
}
