/**
 * GET /api/clients — returns all configured clients for the sidebar/dropdown
 */

import { NextResponse } from 'next/server';
import { Pool } from 'pg';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/ratelimiter',
  max: 3,
});

export async function GET(): Promise<NextResponse> {
  try {
    const { rows } = await pool.query(
      'SELECT client_id, display_name, limits, fail_mode FROM client_configs ORDER BY display_name',
    );
    return NextResponse.json(rows);
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
