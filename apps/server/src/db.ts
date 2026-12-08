import pg from 'pg';
import type { Pool, PoolClient } from 'pg';

export type { Pool, PoolClient };

export type Queryable = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

// int8 (OID 20) arrives as a string by default. Every time and counter column in this
// schema stays below 2^53, so parse it to a JS number once for the whole process.
pg.types.setTypeParser(20, (value) => Number(value));

export function createPool(url: string): Pool {
  const pool = new pg.Pool({ connectionString: url });
  // An idle client can fail (server restart, terminated backend). pg discards it, but an
  // 'error' event with no listener would crash the process.
  pool.on('error', () => {});
  return pool;
}

export async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    client.release();
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
      client.release();
    } catch (rollbackErr) {
      // The connection is in an unknown state: destroy it instead of returning it to the pool.
      client.release(rollbackErr instanceof Error ? rollbackErr : new Error('rollback failed'));
    }
    throw err;
  }
}
