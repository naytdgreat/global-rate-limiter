/**
 * timescale.ts
 * ============
 * TimescaleDB writer for the log worker.
 *
 * Uses a bulk-insert pattern with UNNEST for high throughput:
 * Instead of N individual INSERTs, we batch rows into a single
 * UNNEST query. This achieves 10-100× higher write throughput
 * and dramatically reduces DB round-trips.
 *
 * TimescaleDB's hypertable partitioning (7-day chunks) ensures
 * that bulk inserts are efficiently distributed and indexed.
 */

import { Pool } from 'pg';
import { logger } from '../utils/logger';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RequestLogRow {
  clientId: string;
  apiTarget: string;
  allowed: boolean;
  timestamp: string;       // ISO 8601
  responseTimeMs?: number;
  remainingQuota: number;
  instanceId: string;
  retryAfterMs: number;
  requestId: string;
}

// ---------------------------------------------------------------------------
// TimescaleWriter
// ---------------------------------------------------------------------------

export class TimescaleWriter {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /**
   * Bulk-insert a batch of request log rows using UNNEST.
   * All rows in the batch are inserted in a single DB round-trip.
   *
   * @param rows - Array of log rows to insert (may be empty — no-ops)
   */
  async bulkInsert(rows: RequestLogRow[]): Promise<void> {
    if (rows.length === 0) return;

    // Decompose rows into parallel arrays for UNNEST
    const clientIds      = rows.map(r => r.clientId);
    const apiTargets     = rows.map(r => r.apiTarget);
    const alloweds       = rows.map(r => r.allowed);
    const timestamps     = rows.map(r => r.timestamp);
    const responseTimes  = rows.map(r => r.responseTimeMs ?? null);
    const remainingQuota = rows.map(r => r.remainingQuota);
    const instanceIds    = rows.map(r => r.instanceId);
    const retryAfterMs   = rows.map(r => r.retryAfterMs);
    const requestIds     = rows.map(r => r.requestId);

    const query = `
      INSERT INTO request_logs
        (client_id, api_target, allowed, timestamp,
         response_time_ms, remaining_quota, instance_id, retry_after_ms, request_id)
      SELECT
        UNNEST($1::text[]),
        UNNEST($2::text[]),
        UNNEST($3::boolean[]),
        UNNEST($4::timestamptz[]),
        UNNEST($5::integer[]),
        UNNEST($6::integer[]),
        UNNEST($7::text[]),
        UNNEST($8::integer[]),
        UNNEST($9::text[])
    `;

    const t0 = Date.now();
    await this.pool.query(query, [
      clientIds, apiTargets, alloweds, timestamps,
      responseTimes, remainingQuota, instanceIds, retryAfterMs, requestIds,
    ]);

    // Winston: message string first, meta object second
    logger.debug('Bulk inserted log rows into TimescaleDB', {
      rows: rows.length,
      durationMs: Date.now() - t0,
    });
  }
}
