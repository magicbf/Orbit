import { randomBytes } from 'node:crypto';
import { createPool } from '../../src/db';
import type { Pool } from '../../src/db';
import { migrate } from '../../src/migrate';

export interface TestDatabase {
  url: string;
  pool: Pool;
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const baseUrl = process.env['TEST_DATABASE_URL'];
  if (!baseUrl) {
    throw new Error(
      'TEST_DATABASE_URL is not set. Database tests never skip: start Postgres and export ' +
        'TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres (see the README, "Dev database").',
    );
  }
  const name = `orbit_test_${randomBytes(8).toString('hex')}`;
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;

  const admin = createPool(baseUrl);
  let pool: Pool | undefined;
  let dropped = false;
  const drop = async (): Promise<void> => {
    if (dropped) return;
    dropped = true;
    try {
      await pool?.end();
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [name],
      );
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    } finally {
      await admin.end();
    }
  };

  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    pool = createPool(url.toString());
    await migrate(pool);
  } catch (err) {
    await drop().catch(() => {});
    throw err;
  }
  return { url: url.toString(), pool, drop };
}
