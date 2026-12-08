import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import { createInlineHasher, type PasswordHasher } from '../src/hasher';
import { retiredNameHmac } from '../src/secrets';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { beginSignup, login, makeFixture, signUp, totpCode, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const STEP_MS = 30_000;
const b = toBase64Url;
const INVALID = { error: 'invalid_credentials' };

describe('DELETE /v1/account', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];
  let logs: string[] = [];
  let hashes = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_15' };
    bob = { ...(await makeFixture()), username: 'Bob_15' };
  });
  beforeEach(async () => {
    logs = [];
    hashes = 0;
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function make() {
    const clock = new FakeClock();
    const inner = createInlineHasher();
    const hasher: PasswordHasher = {
      hash: async (...args) => {
        hashes += 1;
        return inner.hash(...args);
      },
    };
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher,
      now: () => clock.now(),
      logStream: new Writable({
        write: (chunk, _e, cb) => {
          logs.push(String(chunk));
          cb();
        },
      }),
    });
    apps.push(app);
    return { app, clock };
  }

  /** Alice and Bob signed up, the clock moved on a step, Alice has a second device. */
  async function both() {
    const { app, clock } = await make();
    const a = await signUp(app, clock, alice);
    const bo = await signUp(app, clock, bob);
    clock.advance(STEP_MS);
    const second = await login(app, alice, a.totpSecret, clock);
    expect(second.status).toBe(200);
    clock.advance(STEP_MS);
    return { app, clock, a, bo, t2: second.body.token as string };
  }

  const body = (f: Fixture, secret: string, clock: FakeClock, over: Record<string, unknown> = {}) => ({
    authKey: b(f.authKey),
    code: totpCode(secret, clock.now()),
    ...over,
  });

  const del = (app: FastifyInstance, token: string | undefined, payload: unknown, ip?: string) =>
    http(app).del('/v1/account', payload, token, ip === undefined ? {} : { ip });

  const count = async (sql: string, params: unknown[]): Promise<number> =>
    (await db.pool.query(sql, params)).rows[0].n;

  const accountId = async (f: Fixture): Promise<string> =>
    (await db.pool.query('SELECT id FROM accounts WHERE username = $1', [f.username.toLowerCase()])).rows[0].id;

  /** Number of rows, over every text, varchar and bytea column of every table, that contain `needle`. */
  async function occurrences(needle: string): Promise<{ table: string; column: string; n: number }[]> {
    const cols = await db.pool.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'character', 'bytea')`,
    );
    const hits: { table: string; column: string; n: number }[] = [];
    for (const c of cols.rows) {
      const t = `"${c.table_name}"`;
      const col = `"${c.column_name}"`;
      const sql =
        c.data_type === 'bytea'
          ? `SELECT count(*)::int AS n FROM ${t} WHERE position(convert_to($1, 'UTF8') in ${col}) > 0`
          : `SELECT count(*)::int AS n FROM ${t} WHERE strpos(${col}::text, $1) > 0`;
      const n: number = (await db.pool.query(sql, [needle])).rows[0].n;
      if (n > 0) hits.push({ table: c.table_name, column: c.column_name, n });
    }
    return hits;
  }

  const intact = async (f: Fixture, devices: number, prekeys: number) => {
    const id = await accountId(f);
    expect(await count('SELECT count(*)::int AS n FROM devices WHERE account_id = $1', [id])).toBe(devices);
    expect(await count('SELECT count(*)::int AS n FROM one_time_prekeys WHERE account_id = $1', [id])).toBe(prekeys);
    expect(await count('SELECT count(*)::int AS n FROM retired_usernames', [])).toBe(0);
  };

  describe('success', () => {
    it('answers 204 with no body, removes account, devices and prekeys, and retires the name by HMAC only', async () => {
      const { app, clock, a } = await both();
      const id = await accountId(alice);
      expect(await count('SELECT count(*)::int AS n FROM one_time_prekeys WHERE account_id = $1', [id])).toBe(20);
      // The scanner finds the name while the account exists, so an empty result later means something.
      expect((await occurrences('alice_15')).map((h) => `${h.table}.${h.column}`)).toEqual(['accounts.username']);

      const res = await app.inject({
        method: 'DELETE',
        url: '/v1/account',
        headers: { authorization: `Bearer ${a.token}` },
        payload: body(alice, a.totpSecret, clock),
      });
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');

      expect(await count('SELECT count(*)::int AS n FROM accounts WHERE id = $1', [id])).toBe(0);
      expect(await count('SELECT count(*)::int AS n FROM devices WHERE account_id = $1', [id])).toBe(0);
      expect(await count('SELECT count(*)::int AS n FROM one_time_prekeys WHERE account_id = $1', [id])).toBe(0);

      const retired = await db.pool.query('SELECT name_hmac, retired_at FROM retired_usernames');
      expect(retired.rows).toHaveLength(1);
      expect(new Uint8Array(retired.rows[0].name_hmac)).toEqual(retiredNameHmac(app.ctx.keys, 'alice_15'));
      expect(retired.rows[0].retired_at).toBe(clock.now());

      for (const spelling of ['alice_15', 'Alice_15', 'ALICE_15']) {
        expect(await occurrences(spelling)).toEqual([]);
      }
    });

    it('leaves the username in no log line', async () => {
      const { app, clock, a } = await both();
      const wrong = await del(app, a.token, body(alice, a.totpSecret, clock, { authKey: b(randomBytes(32)) }));
      expect(wrong.status).toBe(401);
      expect((await del(app, a.token, body(alice, a.totpSecret, clock))).status).toBe(204);
      const text = logs.join('');
      expect(text).toContain('/v1/account');
      for (const secret of [a.token, b(alice.authKey), 'alice_15', 'Alice_15', totpCode(a.totpSecret, clock.now())]) {
        expect(text).not.toContain(secret);
      }
    });

    it('signs every token of the account out and leaves only the caller\'s account deleted', async () => {
      const { app, clock, a, bo, t2 } = await both();
      expect((await del(app, t2, body(alice, a.totpSecret, clock))).status).toBe(204);
      const c = http(app);
      for (const token of [a.token, t2]) {
        expect((await c.get('/v1/devices', undefined, token)).status).toBe(401);
        expect((await c.get('/v1/backup', undefined, token)).status).toBe(401);
      }
      // Bob's account, his device 1 and its prekeys survive, and his token still works.
      const bobId = await accountId(bob);
      expect(await count('SELECT count(*)::int AS n FROM devices WHERE account_id = $1 AND id = 1', [bobId])).toBe(1);
      expect(await count('SELECT count(*)::int AS n FROM one_time_prekeys WHERE account_id = $1', [bobId])).toBe(20);
      expect(await count('SELECT count(*)::int AS n FROM accounts', [])).toBe(1);
      expect((await c.get('/v1/devices', undefined, bo.token)).status).toBe(200);
    });

    it('retires the name for good: salt is fake, login and recovery start are 401, sign-up is the "taken" 409', async () => {
      const { app, clock, a } = await both();
      // What a taken name answers at sign-up, for comparison.
      const taken = await beginSignup(app, clock, { ...bob, salt: randomBytes(16) });
      expect(taken.status).toBe(409);

      expect((await del(app, a.token, body(alice, a.totpSecret, clock))).status).toBe(204);
      clock.advance(STEP_MS);
      const c = http(app);

      const salt = await c.post('/v1/auth/salt', { username: 'alice_15' });
      const unknown = await c.post('/v1/auth/salt', { username: 'never_15' });
      expect(salt.status).toBe(200);
      expect(salt.body.salt).not.toBe(b(alice.salt));
      expect(salt.body.salt).toHaveLength(22);
      expect(unknown.body.salt).toHaveLength(22);

      const log = await login(app, alice, a.totpSecret, clock);
      expect(log.status).toBe(401);
      expect(log.body).toEqual(INVALID);

      const rec = await c.post('/v1/recovery/start', { username: 'Alice_15', recoveryAuthKey: b(alice.recoveryAuthKey) });
      expect(rec.status).toBe(401);
      expect(rec.body).toEqual(INVALID);

      const again = await beginSignup(app, clock, alice);
      expect(again.status).toBe(409);
      expect(again.body).toEqual({ error: 'username_unavailable' });
      expect(JSON.stringify(again.body)).toBe(JSON.stringify(taken.body));
      expect(await count(`SELECT count(*)::int AS n FROM accounts WHERE username = 'alice_15'`, [])).toBe(0);
    });

    it('does not fail when the name is somehow retired already', async () => {
      const { app, clock, a } = await both();
      await db.pool.query('INSERT INTO retired_usernames (name_hmac, retired_at) VALUES ($1, 5)', [
        Buffer.from(retiredNameHmac(app.ctx.keys, 'alice_15')),
      ]);
      expect((await del(app, a.token, body(alice, a.totpSecret, clock))).status).toBe(204);
      const retired = await db.pool.query('SELECT retired_at FROM retired_usernames');
      expect(retired.rows).toEqual([{ retired_at: 5 }]);
      expect(await count('SELECT count(*)::int AS n FROM accounts WHERE username = $1', ['alice_15'])).toBe(0);
    });
  });

  describe('failures', () => {
    it('is 401 without a valid token', async () => {
      const { app, clock, a } = await both();
      expect((await del(app, undefined, body(alice, a.totpSecret, clock))).status).toBe(401);
      expect((await del(app, toBase64Url(randomBytes(32)), body(alice, a.totpSecret, clock))).status).toBe(401);
      await intact(alice, 2, 20);
    });

    it('is 401 for a wrong authKey after exactly one password hash, and changes nothing', async () => {
      const { app, clock, a } = await both();
      hashes = 0;
      const res = await del(app, a.token, body(alice, a.totpSecret, clock, { authKey: b(randomBytes(32)) }));
      expect(res.status).toBe(401);
      expect(res.body).toEqual(INVALID);
      expect(hashes).toBe(1);
      await intact(alice, 2, 20);
      // The code was not spent: the right request still works.
      expect((await del(app, a.token, body(alice, a.totpSecret, clock))).status).toBe(204);
    });

    it('is 401 for a wrong code after one hash, and changes nothing', async () => {
      const { app, clock, a } = await both();
      const good = totpCode(a.totpSecret, clock.now());
      const wrong = good === '000000' ? '000001' : '000000';
      hashes = 0;
      const res = await del(app, a.token, body(alice, a.totpSecret, clock, { code: wrong }));
      expect(res.status).toBe(401);
      expect(res.body).toEqual(INVALID);
      expect(hashes).toBe(1);
      await intact(alice, 2, 20);
      // A code from far outside the accepted steps is wrong too.
      const far = totpCode(a.totpSecret, clock.now() + 10 * STEP_MS);
      expect((await del(app, a.token, body(alice, a.totpSecret, clock, { code: far }))).status).toBe(401);
      await intact(alice, 2, 20);
    });

    it('is 401 for a replayed code (the step of the last use), and changes nothing', async () => {
      const { app, clock, a } = await both();
      // Alice's login in `both()` used the step before this one; consume the current one with a login.
      const used = await login(app, alice, a.totpSecret, clock);
      expect(used.status).toBe(200);
      const res = await del(app, a.token, body(alice, a.totpSecret, clock));
      expect(res.status).toBe(401);
      expect(res.body).toEqual(INVALID);
      await intact(alice, 3, 20);
      // The same step as an earlier one is also dead.
      const older = await del(app, a.token, body(alice, a.totpSecret, clock, { code: totpCode(a.totpSecret, clock.now() - STEP_MS) }));
      expect(older.status).toBe(401);
      await intact(alice, 3, 20);
      // A newer step works.
      clock.advance(STEP_MS);
      expect((await del(app, a.token, body(alice, a.totpSecret, clock))).status).toBe(204);
    });

    it('lets only one of two parallel deletions with the same code win', async () => {
      const { app, clock, a, t2 } = await both();
      const payload = body(alice, a.totpSecret, clock);
      const results = await Promise.all([del(app, a.token, payload), del(app, t2, payload)]);
      expect(results.map((r) => r.status).sort()).toEqual([204, 401]);
      expect(await count('SELECT count(*)::int AS n FROM retired_usernames', [])).toBe(1);
      expect(await count('SELECT count(*)::int AS n FROM accounts WHERE username = $1', ['alice_15'])).toBe(0);
    });

    it('counts failures and gives 429 with Retry-After after ten, even for the right credentials', async () => {
      const { app, clock, a } = await both();
      for (let i = 0; i < 10; i += 1) {
        const res = await del(app, a.token, body(alice, a.totpSecret, clock, { authKey: b(randomBytes(32)) }));
        expect(res.status).toBe(401);
      }
      const limited = await del(app, a.token, body(alice, a.totpSecret, clock));
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'rate_limited' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      await intact(alice, 2, 20);
    });

    it('is 400 for malformed input before any hash or failure count, never a 500', async () => {
      const { app, clock, a } = await both();
      const code = totpCode(a.totpSecret, clock.now());
      const key = b(alice.authKey);
      hashes = 0;
      const bad: unknown[] = [
        {},
        { authKey: key },
        { code },
        { authKey: key, code, extra: 1 },
        { authKey: key, code: 123456 },
        { authKey: key, code: ` ${code.slice(1)}` },
        { authKey: key, code: code.slice(1) },
        { authKey: key, code: `${code}0` },
        { authKey: key, code: '١٢٣٤٥٦' },
        { authKey: `${key}=`, code },
        { authKey: key.slice(1), code },
        { authKey: b(randomBytes(31)), code },
        { authKey: b(randomBytes(33)), code },
        { authKey: key.replace(/[A-Za-z0-9]/, '+'), code },
        { authKey: null, code },
        { authKey: [key], code },
        [],
        'text',
      ];
      for (const payload of bad) {
        const res = await del(app, a.token, payload);
        expect(res.status, JSON.stringify(payload)).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request' });
      }
      expect(hashes).toBe(0);
      // Not counted: the right request is not limited after more than ten bad ones.
      expect((await del(app, a.token, body(alice, a.totpSecret, clock))).status).toBe(204);
    });

    it('is 400 for a missing body or the wrong content type', async () => {
      const { app, a } = await both();
      const auth = { authorization: `Bearer ${a.token}` };
      const none = await app.inject({ method: 'DELETE', url: '/v1/account', headers: auth });
      expect(none.statusCode).toBe(400);
      const text = await app.inject({
        method: 'DELETE',
        url: '/v1/account',
        headers: { ...auth, 'content-type': 'text/plain' },
        payload: 'hello',
      });
      expect(text.statusCode).toBe(400);
      const broken = await app.inject({
        method: 'DELETE',
        url: '/v1/account',
        headers: { ...auth, 'content-type': 'application/json' },
        payload: '{"authKey":',
      });
      expect(broken.statusCode).toBe(400);
      await intact(alice, 2, 20);
    });
  });
});
