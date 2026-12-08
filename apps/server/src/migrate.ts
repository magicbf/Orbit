import { readdir, readFile } from 'node:fs/promises';
import type { Pool } from './db';

const MIGRATION_LOCK_ID = 7003;
const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

export async function migrate(pool: Pool): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  const client = await pool.connect();
  let destroy: Error | undefined;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    try {
      await client.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at bigint NOT NULL)',
      );
      const { rows } = await client.query('SELECT name FROM schema_migrations');
      const done = new Set<string>(rows.map((r) => r.name as string));
      for (const file of files) {
        if (done.has(file)) continue;
        const sql = await readFile(new URL(file, MIGRATIONS_DIR), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)', [
            file,
            Date.now(),
          ]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
        applied.push(file);
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch((e: unknown) => {
        destroy = e instanceof Error ? e : new Error('advisory unlock failed');
      });
    }
  } catch (err) {
    destroy ??= err instanceof Error ? err : new Error('migration failed');
    throw err;
  } finally {
    // A destroyed client closes its connection, which also drops the session-level lock.
    client.release(destroy);
  }
  return applied;
}
