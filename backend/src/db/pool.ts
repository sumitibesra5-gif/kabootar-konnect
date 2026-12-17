import { Pool } from 'pg';
import { config } from '../config';

const useSsl =
  process.env.DATABASE_SSL === 'true' ||
  config.databaseUrl.includes('sslmode=require');

export const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: useSsl ? { rejectUnauthorized: false } : undefined,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

export async function logSystem(
  level: 'info' | 'warn' | 'error',
  module: string,
  message: string,
  meta: Record<string, unknown> = {},
): Promise<void> {
  try {
    await pool.query(
      'INSERT INTO system_logs (level, module, message, meta_json) VALUES ($1, $2, $3, $4)',
      [level, module, message, JSON.stringify(meta)],
    );
  } catch {
    // Avoid recursive logging crashes if DB is temporarily unreachable
  }
}
