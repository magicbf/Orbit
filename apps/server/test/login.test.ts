import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, sha256, toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import { createInlineHasher, type PasswordHasher } from '../src/hasher';
import { deriveServerKeys, fakeSalt, retiredNameHmac } from '../src/secrets';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { beginSignup, login, makeFixture, signUp, totpCode, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const quiet = (): Writable => new Writable({ write: (_c, _e, cb) => cb() });
const STEP_MS = 30_000;
const INVALID = JSON.stringify({ error: 'invalid_credentials' });
const keys = deriveServerKeys(testConfig().masterKey);

describe('salt lookup and login', () => {
  let db: TestDatabase;
  let base: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    base = await makeFixture();
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  /** An app whose hasher counts calls; `calls()` is the number of hashes so far. */
  async function make() {
    const clock = new FakeClock();
    const inner = createInlineHasher();
    let count = 0;
    // Hashes wait here; `hold()` closes the gate, `open()` lets everything waiting through.
    let gate: Promise<void> = Promise.resolve();
    let openGate: () => void = () => {};
    const hasher: PasswordHasher = {
      hash: async (...args) => {
        count += 1;
        await gate;
        return inner.hash(...args);
      },
    };
    const hold = (): void => {
      gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
    };
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher,
      now: () => clock.now(),
      logStream: quiet(),
    });
    apps.push(app);
    return { app, clock, calls: () => count, hold, open: () => openGate() };
  }

  const as = (username: string): Fixture => ({ ...base, username });
  const salt = (app: FastifyInstance, username: unknown, ip?: string) =>
    http(app).post('/v1/auth/salt', { username }, undefined, ip === undefined ? {} : { ip });
  const account = async (username: string) =>
    (await db.pool.query('SELECT * FROM accounts WHERE username = $1', [username.toLowerCase()])).rows[0];
  const deviceRows = async (username: string) =>
    (await db.pool.query('SELECT * FROM devices WHERE account_id = $1 ORDER BY id', [(await account(username)).id])).rows;

  /** A six-digit code that is not valid for any accepted step. */
  function wrongCode(secret: string, nowMs: number): string {
    const valid = [-1, 0, 1].map((d) => totpCode(secret, nowMs + d * STEP_MS));
    for (let n = 0; n < 1000; n += 1) {
      const candidate = String(n).padStart(6, '0');
      if (!valid.includes(candidate)) return candidate;
    }
    throw new Error('unreachable');
  }

  /** Fills the account up to `total` device rows (device 1 already exists) without prekeys. */
  async function fillDevices(username: string, total: number): Promise<void> {
    const acct = await account(username);
    for (let id = 2; id <= total; id += 1) {
      await db.pool.query(`INSERT INTO devices (account_id, id, token_hash, created_at) VALUES ($1, $2, $3, 0)`, [
        acct.id,
        id,
        Buffer.from(randomBytes(32)),
      ]);
    }
    await db.pool.query('UPDATE accounts SET next_device_id = $2 WHERE id = $1', [acct.id, total + 1]);
  }

  describe('POST /v1/auth/salt', () => {
    it('returns the stored salt for an active account', async () => {
      const { app, clock } = await make();
      const f = as('Salty_1');
      await signUp(app, clock, f);
      const res = await salt(app, 'salty_1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ salt: toBase64Url(f.salt) });
      expect(res.body.salt).not.toBe(toBase64Url(fakeSalt(keys, 'salty_1')));
      // Spelling does not matter.
      expect((await salt(app, 'SALTY_1')).body).toEqual(res.body);
    });

    it('returns the fake salt for unknown, pending, retired and invalid usernames, the same every time', async () => {
      const { app, clock } = await make();
      await beginSignup(app, clock, as('pending_1'));
      await db.pool.query('INSERT INTO retired_usernames (name_hmac, retired_at) VALUES ($1, 0)', [
        Buffer.from(retiredNameHmac(keys, 'gone_1')),
      ]);
      for (const name of ['ghost_1', 'pending_1', 'gone_1', 'a b', 'Not A Name!', 'é', 'a\u0000b']) {
        const lower = name.toLowerCase();
        const first = await salt(app, name);
        const second = await salt(app, name);
        expect(first.status).toBe(200);
        expect(first.body.salt).toHaveLength(22);
        expect(first.body).toEqual({ salt: toBase64Url(fakeSalt(keys, lower)) });
        expect(second.body).toEqual(first.body);
      }
    });

    it('returns the fake salt for an account that was really deleted', async () => {
      const { app, clock } = await make();
      const f = as('Deleted_1');
      const { token, totpSecret } = await signUp(app, clock, f);
      expect((await salt(app, 'deleted_1')).body).toEqual({ salt: toBase64Url(f.salt) });
      clock.advance(STEP_MS);
      const gone = await http(app).del(
        '/v1/account',
        { authKey: toBase64Url(f.authKey), code: totpCode(totpSecret, clock.now()) },
        token,
      );
      expect(gone.status).toBe(204);
      const res = await salt(app, 'Deleted_1');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ salt: toBase64Url(fakeSalt(keys, 'deleted_1')) });
    });

    it('does not let a Unicode spelling of a name reveal whether the name exists', async () => {
      const { app, clock } = await make();
      await signUp(app, clock, as('kate'));
      await signUp(app, clock, as('kyle'));
      const kelvin = '\u212Aate'; // KELVIN SIGN lowercases to ASCII "k" under Unicode rules
      const real = await salt(app, 'kate');
      const first = await salt(app, kelvin);
      const second = await salt(app, kelvin);
      expect(first.status).toBe(200);
      expect(first.body.salt).not.toBe(real.body.salt);
      expect(second.body).toEqual(first.body);
      // Exactly what an invalid name with no account gets: keyed on the raw spelling.
      expect(first.body).toEqual({ salt: toBase64Url(fakeSalt(keys, kelvin)) });
      expect((await salt(app, '\u212Aayle')).body).toEqual({ salt: toBase64Url(fakeSalt(keys, '\u212Aayle')) });
      // ASCII letters are still lowercased in the key of an invalid name.
      expect((await salt(app, 'KAT E')).body).toEqual({ salt: toBase64Url(fakeSalt(keys, 'kat e')) });
    });

    it('rejects a username that is not a string, and answers 429 with Retry-After past 60 a minute', async () => {
      const { app, clock } = await make();
      expect((await salt(app, 42)).status).toBe(400);
      for (let i = 0; i < 60; i += 1) expect((await salt(app, `ghost_${i}`, '10.1.1.1')).status).toBe(200);
      const limited = await salt(app, 'ghost_x', '10.1.1.1');
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'rate_limited' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // Another prefix is unaffected, and the window slides.
      expect((await salt(app, 'ghost_x', '10.2.2.2')).status).toBe(200);
      clock.advance(60_000);
      expect((await salt(app, 'ghost_x', '10.1.1.1')).status).toBe(200);
    });
  });

  describe('POST /v1/login', () => {
    it('logs in on a second device with no prekeys and outside the signed list', async () => {
      const { app, clock } = await make();
      const f = as('Login_1');
      const first = await signUp(app, clock, f);
      clock.advance(STEP_MS + 1_000);
      const res = await login(app, f, first.totpSecret, clock);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['deviceId', 'token']);
      expect(res.body.deviceId).toBe(2);
      expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(res.body.token).not.toBe(first.token);

      const devices = await deviceRows('login_1');
      expect(devices.map((d) => d.id)).toEqual([1, 2]);
      const added = devices[1];
      expect(added.signed_prekey_id).toBeNull();
      expect(added.signed_prekey).toBeNull();
      expect(added.signed_prekey_signature).toBeNull();
      expect(added.created_at).toBe(clock.now());
      expect(Buffer.compare(added.token_hash, Buffer.from(sha256(Buffer.from(res.body.token, 'base64url'))))).toBe(0);
      const acct = await account('login_1');
      expect(acct.device_list_ids).toEqual([1]);
      expect(acct.device_list_version).toBe(1);
      expect(acct.next_device_id).toBe(3);
      expect(
        (await db.pool.query('SELECT 1 FROM one_time_prekeys WHERE account_id = $1 AND device_id = 2', [acct.id])).rows,
      ).toHaveLength(0);
      expect(acct.last_totp_step).toBe(Math.floor(clock.now() / STEP_MS));
    });

    it('answers every failure with the same status and body', async () => {
      const { app, clock } = await make();
      const f = as('same_1');
      const { totpSecret } = await signUp(app, clock, f);
      await beginSignup(app, clock, as('pend_1'));
      clock.advance(STEP_MS + 1_000);
      const good = totpCode(totpSecret, clock.now());

      const results = [
        await login(app, f, totpSecret, clock, { authKey: randomBytes(32) }),
        await login(app, f, totpSecret, clock, { code: wrongCode(totpSecret, clock.now()) }),
        await login(app, f, totpSecret, clock, { username: 'nobody_1' }),
        await login(app, f, totpSecret, clock, { username: 'pend_1' }),
        // The code the sign-up already used.
        await login(app, f, totpSecret, clock, { code: totpCode(totpSecret, clock.now() - STEP_MS) }),
        await login(app, f, totpSecret, clock, { username: 'a b' }),
        await login(app, f, totpSecret, clock, { username: 'é_é' }),
        await login(app, f, totpSecret, clock, { username: 'x'.repeat(255) }),
      ];
      for (const res of results) {
        expect(res.status).toBe(401);
        expect(JSON.stringify(res.body)).toBe(INVALID);
      }
      expect(await deviceRows('same_1')).toHaveLength(1);
      // None of it consumed the good code.
      expect((await login(app, f, totpSecret, clock, { code: good })).status).toBe(200);
    });

    it('answers a login under a Unicode lookalike of an existing name like any other failure', async () => {
      const { app, clock } = await make();
      const f = as('kate');
      const { totpSecret } = await signUp(app, clock, f);
      clock.advance(STEP_MS + 1_000);
      const res = await login(app, f, totpSecret, clock, { username: '\u212Aate' });
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).toBe(INVALID);
      expect(await deviceRows('kate')).toHaveLength(1);
    });

    it('counts attempts still hashing toward the failure limit', async () => {
      const { app, clock, calls, hold, open } = await make();
      const f = as('burst_1');
      await signUp(app, clock, f);
      const other = as('burst_2');
      const otherSecret = (await signUp(app, clock, other)).totpSecret;
      clock.advance(STEP_MS + 1_000);

      hold();
      const before = calls();
      const burst = Array.from({ length: 12 }, () => login(app, f, '', clock, { authKey: randomBytes(32), code: '000000' }));
      // The ten that were let in are waiting on the hasher; the other two are already answered.
      while (calls() - before < 10) await new Promise((r) => setTimeout(r, 1));
      open();
      const results = await Promise.all(burst);
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((x) => x === 401)).toHaveLength(10);
      expect(statuses.filter((x) => x === 429)).toHaveLength(2);
      expect(calls() - before).toBe(10);
      for (const r of results.filter((x) => x.status === 429)) {
        expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
        expect(r.body).toEqual({ error: 'rate_limited' });
      }
      // The same IP can still log in to another account.
      const ok = await login(app, other, otherSecret, clock);
      expect(ok.status).toBe(200);
    });

    it('does not count successful logins against the failure limit', async () => {
      const { app, clock } = await make();
      const f = as('okay_1');
      const { totpSecret } = await signUp(app, clock, f);
      for (let i = 1; i <= 12; i += 1) {
        clock.advance(STEP_MS);
        expect((await login(app, f, totpSecret, clock)).status).toBe(200);
      }
    });

    it('rejects input of the wrong type or shape with 400, never 500', async () => {
      const { app, clock } = await make();
      const f = as('shape_1');
      await signUp(app, clock, f);
      const c = http(app);
      const ok = { username: f.username, authKey: toBase64Url(f.authKey), code: '123456' };
      for (const body of [
        { ...ok, username: 7 },
        { ...ok, code: 123456 },
        { ...ok, code: ' 12345' },
        { ...ok, authKey: 'AAAA' },
        { ...ok, authKey: `${toBase64Url(f.authKey).slice(0, 42)}B` },
        { username: f.username },
      ]) {
        expect((await c.post('/v1/login', body)).status).toBe(400);
      }
    });

    it('hashes exactly once per attempt and checks no code before the password passes', async () => {
      const { app, clock, calls } = await make();
      const f = as('work_1');
      const { totpSecret } = await signUp(app, clock, f);
      clock.advance(STEP_MS + 1_000);
      const stepBefore = (await account('work_1')).last_totp_step;
      const attempts: Array<Parameters<typeof login>[4]> = [
        { authKey: randomBytes(32) }, // wrong password, valid code
        { username: 'nobody_2' },
        { code: wrongCode(totpSecret, clock.now()) },
        { username: 'a b' },
      ];
      for (const opts of attempts) {
        const before = calls();
        expect((await login(app, f, totpSecret, clock, opts)).status).toBe(401);
        expect(calls() - before).toBe(1);
      }
      // The wrong password came with a valid code; that code is still unused.
      expect((await account('work_1')).last_totp_step).toBe(stepBefore);
    });

    it('accepts a code once, in sequence and in parallel', async () => {
      const { app, clock } = await make();
      const f = as('once_1');
      const { totpSecret } = await signUp(app, clock, f);
      clock.advance(STEP_MS + 1_000);

      const [a, b] = await Promise.all([
        login(app, f, totpSecret, clock),
        login(app, f, totpSecret, clock),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 401]);
      expect((await login(app, f, totpSecret, clock)).status).toBe(401);
      expect(await deviceRows('once_1')).toHaveLength(2);
    });

    it('rejects a code from an earlier step once a later step was used', async () => {
      const { app, clock } = await make();
      const f = as('steps_1');
      const { totpSecret } = await signUp(app, clock, f);
      clock.advance(STEP_MS + 1_000);
      const next = totpCode(totpSecret, clock.now() + STEP_MS);
      const current = totpCode(totpSecret, clock.now());
      expect((await login(app, f, totpSecret, clock, { code: next })).status).toBe(200);
      const late = await login(app, f, totpSecret, clock, { code: current });
      expect(late.status).toBe(401);
      expect(JSON.stringify(late.body)).toBe(INVALID);
    });

    it('limits failures per username, for unknown and known accounts alike, even with correct credentials', async () => {
      const { app, clock } = await make();
      const f = as('limit_1');
      const { totpSecret } = await signUp(app, clock, f);
      clock.advance(STEP_MS + 1_000);

      for (const name of ['ghost_user', f.username]) {
        for (let i = 0; i < 10; i += 1) {
          const res = await login(app, f, totpSecret, clock, { username: name, authKey: randomBytes(32) });
          expect(res.status).toBe(401);
        }
        const limited = await login(app, f, totpSecret, clock, { username: name });
        expect(limited.status).toBe(429);
        expect(limited.body).toEqual({ error: 'rate_limited' });
        expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      }
      // The correct credentials were refused, not consumed.
      expect(await deviceRows('limit_1')).toHaveLength(1);
      clock.advance(3_600_000);
      expect((await login(app, f, totpSecret, clock)).status).toBe(200);
    });

    it('counts invalid username syntax against its raw lowercased spelling', async () => {
      const { app, clock } = await make();
      const f = as('syntax_1');
      const { totpSecret } = await signUp(app, clock, f);
      for (let i = 0; i < 10; i += 1) {
        expect((await login(app, f, totpSecret, clock, { username: i % 2 ? 'A B' : 'a b' })).status).toBe(401);
      }
      expect((await login(app, f, totpSecret, clock, { username: 'A b' })).status).toBe(429);
    });

    it('limits an IP prefix after 30 failures across usernames, and no other prefix', async () => {
      const { app, clock } = await make();
      const f = as('ip_1');
      const { totpSecret } = await signUp(app, clock, f, { ip: '10.9.9.9' });
      clock.advance(STEP_MS + 1_000);
      for (let i = 0; i < 30; i += 1) {
        const res = await login(app, f, totpSecret, clock, { username: `ghost_${i}`, ip: '10.3.3.1' });
        expect(res.status).toBe(401);
      }
      const limited = await login(app, f, totpSecret, clock, { ip: '10.3.3.77' });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await login(app, f, totpSecret, clock, { ip: '10.4.4.4' })).status).toBe(200);
    });

    it('refuses the 65th device with 409 and leaves the code unused', async () => {
      const { app, clock } = await make();
      const f = as('cap_1');
      const { totpSecret } = await signUp(app, clock, f);
      await fillDevices('cap_1', 64);
      clock.advance(STEP_MS + 1_000);
      const res = await login(app, f, totpSecret, clock);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'too_many_devices' });
      expect(await deviceRows('cap_1')).toHaveLength(64);
      expect((await account('cap_1')).last_totp_step).toBe(Math.floor(clock.now() / STEP_MS) - 1);
      expect((await account('cap_1')).next_device_id).toBe(65);
    });

    it('lets only one of two parallel logins take the 64th device', async () => {
      const { app, clock } = await make();
      const f = as('race_1');
      const { totpSecret } = await signUp(app, clock, f);
      await fillDevices('race_1', 63);
      clock.advance(STEP_MS + 1_000);
      const results = await Promise.all([
        login(app, f, totpSecret, clock, { code: totpCode(totpSecret, clock.now()) }),
        login(app, f, totpSecret, clock, { code: totpCode(totpSecret, clock.now() + STEP_MS) }),
      ]);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status !== 200).every((r) => r.status === 401 || r.status === 409)).toBe(true);
      expect(await deviceRows('race_1')).toHaveLength(64);
    });
  });
});
