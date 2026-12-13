import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, withTx } from '../src/db';
import { migrate } from '../src/migrate';
import { createTestDatabase } from './helpers/testdb';

const baseUrl = process.env['TEST_DATABASE_URL'];

async function tableNames(pool: { query: (t: string) => Promise<{ rows: any[] }> }): Promise<string[]> {
  const { rows } = await pool.query(
    "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
  );
  return rows.map((r) => r.table_name as string);
}

function insertAccount(
  q: { query: (t: string, v?: unknown[]) => Promise<unknown> },
  id: string,
  username: string,
  state = 'active',
): Promise<unknown> {
  const b = Buffer.alloc(4, 1);
  return q.query(
    `insert into accounts (id, username, state, salt, password_verifier, kdf_salt, kdf_ops, kdf_mem,
       recovery_verifier, identity_key, totp_secret_enc, created_at)
     values ($1, $2, $3, $4, $4, $4, 2, 19922944, $4, $4, $4, $5)`,
    [id, username, state, b, 1000],
  );
}

describe('migrations', () => {
  const dbs: Awaited<ReturnType<typeof createTestDatabase>>[] = [];
  afterAll(async () => {
    await Promise.all(dbs.map((d) => d.drop()));
  });

  // A bare database: createTestDatabase migrates, so create another pool on a fresh name via the helper's url.
  async function freshUnmigrated() {
    const admin = createPool(baseUrl as string);
    const name = `orbit_test_raw_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`create database ${name}`);
    const u = new URL(baseUrl as string);
    u.pathname = `/${name}`;
    const pool = createPool(u.toString());
    return {
      pool,
      async drop() {
        await pool.end();
        await admin.query(`drop database ${name} with (force)`);
        await admin.end();
      },
    };
  }

  it('applies each migration once, in order, and is idempotent', async () => {
    const raw = await freshUnmigrated();
    try {
      expect(await migrate(raw.pool)).toEqual(['0001_init.sql', '0002_envelopes.sql', '0003_link.sql', '0004_sealed.sql', '0005_ephemeral.sql', '0006_blobs.sql']);
      expect(await migrate(raw.pool)).toEqual([]);
      const { rows } = await raw.pool.query('select name from schema_migrations order by name');
      expect(rows).toEqual([{ name: '0001_init.sql' }, { name: '0002_envelopes.sql' }, { name: '0003_link.sql' }, { name: '0004_sealed.sql' }, { name: '0005_ephemeral.sql' }, { name: '0006_blobs.sql' }]);
    } finally {
      await raw.drop();
    }
  });

  it('creates the expected tables', async () => {
    const db = await createTestDatabase();
    dbs.push(db);
    expect(await tableNames(db.pool)).toEqual([
      'accounts',
      'blobs',
      'devices',
      'envelopes',
      'link_requests',
      'one_time_prekeys',
      'retired_usernames',
      'schema_migrations',
    ]);
  });

  it('runs two concurrent migrations on a fresh database safely', async () => {
    const raw = await freshUnmigrated();
    try {
      const results = await Promise.all([migrate(raw.pool), migrate(raw.pool)]);
      expect(results.flat()).toEqual(['0001_init.sql', '0002_envelopes.sql', '0003_link.sql', '0004_sealed.sql', '0005_ephemeral.sql', '0006_blobs.sql']);
      expect(await tableNames(raw.pool)).toContain('accounts');
      const { rows } = await raw.pool.query('select count(*)::int as n from schema_migrations');
      expect(rows[0].n).toBe(6);
    } finally {
      await raw.drop();
    }
  });

  describe('schema', () => {
    let db: Awaited<ReturnType<typeof createTestDatabase>>;
    beforeAll(async () => {
      db = await createTestDatabase();
      dbs.push(db);
    });

    it('rejects an invalid account state', async () => {
      await expect(insertAccount(db.pool, randomUUID(), 'bogus_state', 'bogus')).rejects.toThrow();
    });

    it('rejects a duplicate username with 23505', async () => {
      await insertAccount(db.pool, randomUUID(), 'dupe');
      await expect(insertAccount(db.pool, randomUUID(), 'dupe')).rejects.toMatchObject({ code: '23505' });
    });

    it('cascades account deletion to devices and one-time prekeys', async () => {
      const id = randomUUID();
      await insertAccount(db.pool, id, 'cascade');
      await db.pool.query(
        'insert into devices (account_id, id, token_hash, created_at) values ($1, 1, $2, 1000)',
        [id, Buffer.from('tokenhash-cascade')],
      );
      await db.pool.query(
        'insert into one_time_prekeys (account_id, device_id, id, public_key) values ($1, 1, 7, $2)',
        [id, Buffer.alloc(32, 2)],
      );
      await db.pool.query('delete from accounts where id = $1', [id]);
      const devices = await db.pool.query('select 1 from devices where account_id = $1', [id]);
      const prekeys = await db.pool.query('select 1 from one_time_prekeys where account_id = $1', [id]);
      expect(devices.rowCount).toBe(0);
      expect(prekeys.rowCount).toBe(0);
    });

    it('returns bigint columns as numbers', async () => {
      const id = randomUUID();
      await insertAccount(db.pool, id, 'bigint_user');
      const { rows } = await db.pool.query('select created_at, backup_version from accounts where id = $1', [id]);
      expect(rows[0].created_at).toBe(1000);
      expect(typeof rows[0].created_at).toBe('number');
      expect(typeof rows[0].backup_version).toBe('number');
      const big = await db.pool.query('select 9007199254740991::bigint as v');
      expect(big.rows[0].v).toBe(9007199254740991);
    });

    it('stores signed prekey ids as bigint so every u32 value fits', async () => {
      const { rows } = await db.pool.query(
        `select data_type from information_schema.columns
          where table_name = 'devices' and column_name = 'signed_prekey_id'`,
      );
      expect(rows).toEqual([{ data_type: 'bigint' }]);
    });

    it('withTx commits on success and rolls back on throw', async () => {
      const keep = randomUUID();
      await withTx(db.pool, (c) => insertAccount(c, keep, 'tx_keep'));
      const gone = randomUUID();
      await expect(
        withTx(db.pool, async (c) => {
          await insertAccount(c, gone, 'tx_gone');
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      const rows = await db.pool.query('select id from accounts where id = any($1)', [[keep, gone]]);
      expect(rows.rows.map((r) => r.id)).toEqual([keep]);
    });
  });
});

describe('createTestDatabase', () => {
  it('fails loudly when TEST_DATABASE_URL is unset', async () => {
    const saved = process.env['TEST_DATABASE_URL'];
    delete process.env['TEST_DATABASE_URL'];
    try {
      await expect(createTestDatabase()).rejects.toThrow(/TEST_DATABASE_URL/);
    } finally {
      if (saved !== undefined) process.env['TEST_DATABASE_URL'] = saved;
    }
  });

  it('drop() removes the database even with lingering connections', async () => {
    const db = await createTestDatabase();
    const name = new URL(db.url).pathname.slice(1);
    expect(name).toMatch(/^orbit_test_[0-9a-f]+$/);
    await db.pool.query('select 1');
    await db.drop();
    const admin = createPool(process.env['TEST_DATABASE_URL'] as string);
    try {
      const { rowCount } = await admin.query('select 1 from pg_database where datname = $1', [name]);
      expect(rowCount).toBe(0);
    } finally {
      await admin.end();
    }
  });
});
