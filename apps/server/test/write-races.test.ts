import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import type { PoolClient, Queryable } from '../src/db';
import { createInlineHasher } from '../src/hasher';
import { deriveServerKeys, encryptTotpSecret, retiredNameHmac } from '../src/secrets';
import { generateTotpSecret } from '../src/totp';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import {
  backupWire,
  beginSignup,
  login,
  makeFixture,
  oneTimePreKeysWire,
  signUp,
  signedListWire,
  totpCode,
  type Fixture,
} from './helpers/fixture';
import { http, type HttpResponse } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const STEP_MS = 30_000;
const b = toBase64Url;
const INVALID = { error: 'invalid_credentials' };
const keys = deriveServerKeys(testConfig().masterKey);

/**
 * Requests that passed authentication and then wait on a row lock while the caller's device
 * (or the whole account) goes away. Each test holds the lock from a second connection, waits
 * until the request is blocked on it, changes the rows there, and only then commits.
 */
describe('writes racing a revocation', () => {
  let db: TestDatabase;
  let alice: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_14' };
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function make() {
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    apps.push(app);
    return { app, clock };
  }

  /** Alice signed up (device 1, token t1) and logged in once more (device 2, token t2). */
  async function aliceWithTwoDevices() {
    const { app, clock } = await make();
    const first = await signUp(app, clock, alice);
    clock.advance(STEP_MS);
    const second = await login(app, alice, first.totpSecret, clock);
    expect(second.status).toBe(200);
    clock.advance(STEP_MS);
    const { rows } = await db.pool.query('SELECT id FROM accounts WHERE username = $1', [alice.username.toLowerCase()]);
    return {
      app,
      clock,
      accountId: rows[0].id as string,
      t1: first.token,
      t2: second.body.token as string,
      secret: first.totpSecret,
    };
  }

  /** Counts `fail()` on the failure guard's tickets (recorded credential failures). */
  function countFailures(app: FastifyInstance): () => number {
    let n = 0;
    const guard = app.ctx.failures;
    const begin = guard.begin.bind(guard);
    vi.spyOn(guard, 'begin').mockImplementation((u, ip) => {
      const r = begin(u, ip);
      if (r.limited) return r;
      return {
        limited: false,
        ticket: {
          fail: () => {
            n += 1;
            r.ticket.fail();
          },
          release: () => r.ticket.release(),
        },
      };
    });
    return () => n;
  }

  const snapshot = async (q: Queryable) => ({
    accounts: (await q.query('SELECT * FROM accounts ORDER BY username')).rows,
    devices: (await q.query('SELECT * FROM devices ORDER BY account_id, id')).rows,
    prekeys: (await q.query('SELECT account_id, device_id, id FROM one_time_prekeys ORDER BY 1, 2, 3')).rows,
    retired: (await q.query('SELECT * FROM retired_usernames ORDER BY name_hmac')).rows,
  });

  /** Holds the lock `sql` takes from another connection; `release` commits and unblocks. */
  async function hold(sql: string, params: unknown[]) {
    const client = await db.pool.connect();
    await client.query('BEGIN');
    await client.query(sql, params);
    return {
      client,
      async release() {
        await client.query('COMMIT');
        client.release();
      },
    };
  }

  async function waitForBlocked(n: number) {
    for (let i = 0; i < 400; i += 1) {
      const res = await db.pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (res.rows[0].n >= n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`fewer than ${n} backends blocked on a lock`);
  }

  const ACCOUNT_LOCK = 'SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE';

  /**
   * Holds `lockSql`, sends the request, waits until it is blocked, runs `revoke` inside the
   * holding transaction and commits. The request must then be a plain 401 that changes nothing:
   * the rows afterwards are exactly the ones the holder committed.
   */
  async function expectRevoked(
    app: FastifyInstance,
    accountId: string,
    send: () => Promise<HttpResponse>,
    revoke: (c: PoolClient) => Promise<unknown>,
    lockSql = ACCOUNT_LOCK,
  ) {
    const failures = countFailures(app);
    const lock = await hold(lockSql, [accountId]);
    const pending = send();
    let committed: Awaited<ReturnType<typeof snapshot>>;
    try {
      await waitForBlocked(1);
      await revoke(lock.client);
      committed = await snapshot(lock.client);
    } finally {
      await lock.release();
    }
    const res = await pending;
    expect(res.status).toBe(401);
    expect(res.body).toEqual(INVALID);
    expect(await snapshot(db.pool)).toEqual(committed);
    // Not a credential failure: the caller showed the right key, only its token was revoked.
    expect(failures()).toBe(0);
  }

  /** What a committed recovery reset does to the rows a stale writer cares about. */
  const resetLike = (accountId: string) => async (c: PoolClient) => {
    await c.query('DELETE FROM devices WHERE account_id = $1', [accountId]);
    await c.query('UPDATE accounts SET backup_version = backup_version + 1 WHERE id = $1', [accountId]);
  };
  /** What a committed `DELETE /v1/devices/1` from another device does. */
  const dropDevice1 = (accountId: string) => async (c: PoolClient) =>
    c.query('DELETE FROM devices WHERE account_id = $1 AND id = 1', [accountId]);

  it('PUT /v1/backup whose baseVersion a recovery reset made current (scenario A) is 401', async () => {
    const { app, accountId, t1 } = await aliceWithTwoDevices();
    await expectRevoked(
      app,
      accountId,
      () => http(app).put('/v1/backup', { backup: backupWire(alice), baseVersion: 2 }, t1),
      resetLike(accountId),
    );
  });

  it('PUT /v1/backup after the caller device was deleted is 401', async () => {
    const { app, accountId, t1 } = await aliceWithTwoDevices();
    await expectRevoked(
      app,
      accountId,
      () => http(app).put('/v1/backup', { backup: backupWire(alice), baseVersion: 1 }, t1),
      dropDevice1(accountId),
    );
  });

  it('PUT /v1/recovery after a recovery reset (scenario C) is 401 and keeps the recovery verifier', async () => {
    const { app, accountId, t1 } = await aliceWithTwoDevices();
    const body = {
      currentAuthKey: b(alice.authKey),
      newRecoveryAuthKey: b(randomBytes(32)),
      backup: backupWire(alice),
      baseVersion: 2,
    };
    await expectRevoked(app, accountId, () => http(app).put('/v1/recovery', body, t1), resetLike(accountId));
  });

  it('PUT /v1/password after the caller device was deleted is 401', async () => {
    const { app, accountId, t1 } = await aliceWithTwoDevices();
    const body = { currentAuthKey: b(alice.authKey), newSalt: b(randomBytes(16)), newAuthKey: b(randomBytes(32)) };
    await expectRevoked(app, accountId, () => http(app).put('/v1/password', body, t1), dropDevice1(accountId));
  });

  it('PUT /v1/device-list after the caller device was deleted is 401', async () => {
    const { app, accountId, t1 } = await aliceWithTwoDevices();
    await expectRevoked(
      app,
      accountId,
      () => http(app).put('/v1/device-list', signedListWire(alice, 2, [2]), t1),
      dropDevice1(accountId),
    );
  });

  it('DELETE /v1/devices/:id after the caller device was deleted (scenario B) is 401 and deletes nothing', async () => {
    const { app, accountId, t1 } = await aliceWithTwoDevices();
    await expectRevoked(app, accountId, () => http(app).del('/v1/devices/2', undefined, t1), dropDevice1(accountId));
  });

  it('DELETE /v1/devices/:id after a recovery reset that created a new device leaves the new device', async () => {
    const { app, accountId, t1 } = await aliceWithTwoDevices();
    await expectRevoked(
      app,
      accountId,
      () => http(app).del('/v1/devices/3', undefined, t1),
      async (c) => {
        await c.query('DELETE FROM devices WHERE account_id = $1', [accountId]);
        await c.query(
          `INSERT INTO devices (account_id, id, token_hash, created_at) VALUES ($1, 3, $2, 0)`,
          [accountId, Buffer.from(randomBytes(32))],
        );
        await c.query('UPDATE accounts SET next_device_id = 4 WHERE id = $1', [accountId]);
      },
    );
  });

  it('DELETE /v1/account after the caller device was deleted is 401 and retires nothing', async () => {
    const { app, clock, accountId, t1, secret } = await aliceWithTwoDevices();
    const body = { authKey: b(alice.authKey), code: totpCode(secret, clock.now()) };
    await expectRevoked(app, accountId, () => http(app).del('/v1/account', body, t1), dropDevice1(accountId));
  });

  it('PUT /v1/keys after the caller device was deleted is 401 and stores no prekey', async () => {
    const { app, accountId, t1 } = await aliceWithTwoDevices();
    await expectRevoked(
      app,
      accountId,
      () => http(app).put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(500, 3) }, t1),
      dropDevice1(accountId),
      'SELECT 1 FROM devices WHERE account_id = $1 AND id = 1 FOR UPDATE',
    );
  });

  it('the same writes still succeed for a device that was not revoked', async () => {
    const { app, accountId, t2 } = await aliceWithTwoDevices();
    const lock = await hold(ACCOUNT_LOCK, [accountId]);
    const pending = http(app).put('/v1/backup', { backup: backupWire(alice), baseVersion: 1 }, t2);
    try {
      await waitForBlocked(1);
      await dropDevice1(accountId)(lock.client);
    } finally {
      await lock.release();
    }
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ version: 2 });
  });
});

describe('login racing a recovery reset', () => {
  let db: TestDatabase;
  let alice: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_14' };
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function waitForBlocked(n: number) {
    for (let i = 0; i < 400; i += 1) {
      const res = await db.pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (res.rows[0].n >= n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`fewer than ${n} backends blocked on a lock`);
  }

  const cases = [
    { name: 'a new password and a new authenticator', password: true, totp: true },
    { name: 'a new authenticator only', password: false, totp: true },
    { name: 'a new password only', password: true, totp: false },
  ];
  for (const c of cases) {
    it(`is a counted 401 that creates no device when ${c.name} committed while it waited`, async () => {
      const clock = new FakeClock();
      const app = await buildApp({
        config: testConfig({ limits: { ...testConfig().limits, failuresPerUsernamePerHour: 2 } }),
        pool: db.pool,
        hasher: createInlineHasher(),
        now: () => clock.now(),
        logStream: new Writable({ write: (_c, _e, cb) => cb() }),
      });
      apps.push(app);
      const { totpSecret } = await signUp(app, clock, alice);
      clock.advance(STEP_MS);
      const { rows } = await db.pool.query('SELECT id FROM accounts WHERE username = $1', [alice.username.toLowerCase()]);
      const accountId: string = rows[0].id;

      const client = await db.pool.connect();
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
      const pending = login(app, alice, totpSecret, clock);
      await waitForBlocked(1);
      // What a recovery finish commits: every device gone, a new one, new credentials.
      await client.query('DELETE FROM devices WHERE account_id = $1', [accountId]);
      await client.query(`INSERT INTO devices (account_id, id, token_hash, created_at) VALUES ($1, 2, $2, 0)`, [
        accountId,
        Buffer.from(randomBytes(32)),
      ]);
      await client.query('UPDATE accounts SET next_device_id = 3 WHERE id = $1', [accountId]);
      if (c.password) {
        await client.query('UPDATE accounts SET password_verifier = $2 WHERE id = $1', [
          accountId,
          Buffer.from(randomBytes(32)),
        ]);
      }
      if (c.totp) {
        await client.query('UPDATE accounts SET totp_secret_enc = $2 WHERE id = $1', [
          accountId,
          Buffer.from(encryptTotpSecret(keys, accountId, generateTotpSecret())),
        ]);
      }
      const committed = (await client.query('SELECT * FROM accounts WHERE id = $1', [accountId])).rows[0];
      await client.query('COMMIT');
      client.release();

      const res = await pending;
      expect(res.status).toBe(401);
      expect(res.body).toEqual(INVALID);
      const devices = await db.pool.query('SELECT id FROM devices WHERE account_id = $1', [accountId]);
      expect(devices.rows).toEqual([{ id: 2 }]);
      // The TOTP step was not consumed and nothing else changed.
      expect((await db.pool.query('SELECT * FROM accounts WHERE id = $1', [accountId])).rows[0]).toEqual(committed);
      // Counted like a wrong password: with a limit of two, one more failure locks the name.
      expect((await login(app, alice, totpSecret, clock, { authKey: randomBytes(32) })).status).toBe(401);
      expect((await login(app, alice, totpSecret, clock)).status).toBe(429);
    });
  }
});

describe('sign-up racing an account deletion', () => {
  let db: TestDatabase;
  let alice: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_14' };
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  it('does not issue a name whose retirement committed while the sign-up insert waited', async () => {
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    apps.push(app);
    await signUp(app, clock, alice);
    const name = alice.username.toLowerCase();

    // The deletion transaction: retire the name and delete the account, not yet committed.
    const client = await db.pool.connect();
    await client.query('BEGIN');
    await client.query('INSERT INTO retired_usernames (name_hmac, retired_at) VALUES ($1, $2)', [
      Buffer.from(retiredNameHmac(keys, name)),
      clock.now(),
    ]);
    await client.query('DELETE FROM accounts WHERE username = $1', [name]);

    const other = { ...(await makeFixture()), username: 'ALICE_14' };
    const pending = beginSignup(app, clock, other);
    // The insert waits on the unique index behind the deleted row.
    for (let i = 0; ; i += 1) {
      const res = await db.pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (res.rows[0].n >= 1) break;
      if (i > 400) throw new Error('sign-up never blocked');
      await new Promise((r) => setTimeout(r, 10));
    }
    await client.query('COMMIT');
    client.release();

    const res = await pending;
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'username_unavailable' });
    expect((await db.pool.query('SELECT 1 FROM accounts WHERE username = $1', [name])).rows).toEqual([]);
  });
});
