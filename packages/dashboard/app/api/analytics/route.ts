/**
 * app/api/analytics/route.ts
 * ==========================
 * REST endpoint for historical analytics queries.
 *
 * GET /api/analytics?clientId=X&days=10|15|30&apiTarget=Y&metric=allowed|denied|avg_response_ms
 *
 * Returns daily aggregated data from the TimescaleDB daily_stats
 * continuous aggregate for use in the trend charts.
 */

import { NextRequest, NextResponse } from 'next/server';
import { Pool } from 'pg';

// Module-level pool — reused across requests in the same serverless instance
const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/ratelimiter',
  max: 5,
});

export async function GET(req: NextRequest): Promise<NextResponse> {
  const { searchParams } = new URL(req.url);
  const clientId  = searchParams.get('clientId');
  const daysParam = searchParams.get('days') ?? '30';
  const apiTarget = searchParams.get('apiTarget') ?? null;
  const days      = [10, 15, 30].includes(parseInt(daysParam)) ? parseInt(daysParam) : 30;

  if (!clientId) {
    return NextResponse.json({ error: 'clientId is required' }, { status: 400 });
  }

  try {
    // Query daily_stats continuous aggregate for the requested time window.
    // COALESCE handles days with zero activity (no rows in aggregate).
    const query = `
      SELECT
        bucket::date                   AS date,
        SUM(total_requests)            AS total,
        SUM(allowed_requests)          AS allowed,
        SUM(denied_requests)           AS denied,
        AVG(avg_response_ms)           AS avg_response_ms,
        AVG(p95_response_ms)           AS p95_response_ms,
        AVG(avg_quota_remaining)       AS avg_quota_remaining
      FROM daily_stats
      WHERE client_id = $1
        AND bucket >= NOW() - ($2 || ' days')::INTERVAL
        ${apiTarget ? 'AND api_target = $3' : ''}
      GROUP BY date
      ORDER BY date ASC
    `;

    const params: (string | number)[] = [clientId, days];
    if (apiTarget) params.push(apiTarget);

    const { rows } = await pool.query(query, params);

    // Also fetch summary stats for the selected period
    const summaryQuery = `
      SELECT
        SUM(total_requests)            AS total_requests,
        SUM(allowed_requests)          AS total_allowed,
        SUM(denied_requests)           AS total_denied,
        AVG(avg_response_ms)           AS overall_avg_response_ms,
        CASE WHEN SUM(total_requests) > 0
          THEN ROUND(SUM(denied_requests)::numeric / SUM(total_requests) * 100, 2)
          ELSE 0
        END                            AS denial_rate_pct
      FROM daily_stats
      WHERE client_id = $1
        AND bucket >= NOW() - ($2 || ' days')::INTERVAL
        ${apiTarget ? 'AND api_target = $3' : ''}
    `;

    const { rows: summaryRows } = await pool.query(summaryQuery, params);

    return NextResponse.json({
      clientId,
      days,
      apiTarget: apiTarget ?? 'all',
      summary: summaryRows[0] ?? {},
      series: rows,
    });

  } catch (err) {
    console.error('[analytics API] Error:', err);
    return NextResponse.json({ error: 'Database query failed' }, { status: 500 });
  }
}

/**
 * GET /api/analytics/clients — list all known clients for the filter dropdown
 */
export async function HEAD(_req: NextRequest): Promise<NextResponse> {
  const { rows } = await pool.query('SELECT client_id, display_name FROM client_configs ORDER BY display_name');
  return NextResponse.json(rows);
}
