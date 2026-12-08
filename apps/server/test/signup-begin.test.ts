import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { fromBase64Url, solvePow, toBase64Url, verifyPow } from '@orbit/crypto';
import { sweepExpiredPending } from '../src/accounts';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { retiredNameHmac } from '../src/secrets';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { accountBody, beginSignup, makeFixture, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const quiet = (): Writable => new Writable({ write: (_c, _e, cb) => cb() });

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(s: string): Uint8Array {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of s) {
    buffer = (buffer << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

describe('sign-up challenge and pending account creation', () => {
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

  async function make(signupPerHour = 1000) {
    const clock = new FakeClock();
    const config = testConfig();
    const app = await buildApp({
      config: { ...config, limits: { ...config.limits, signupPerHour } },
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: quiet(),
    });
    apps.push(app);
    return { app, clock };
  }

  const as = (username: string): Fixture => ({ ...base, username });

  async function solved(app: FastifyInstance): Promise<{ challenge: string; nonce: number }> {
    const res = await http(app).get('/v1/signup/challenge');
    return { challenge: res.body.challenge, nonce: solvePow(fromBase64Url(res.body.challenge), res.body.difficultyBits) };
  }

  describe('GET /v1/signup/challenge', () => {
    it('returns a challenge with the configured difficulty and expiry', async () => {
      const { app, clock } = await make();
      const res = await http(app).get('/v1/signup/challenge');
      expect(res.status).toBe(200);
      expect(typeof res.body.challenge).toBe('string');
      expect(res.body.difficultyBits).toBe(4);
      expect(res.body.expiresAt).toBe(clock.now() + 300000);
    });
  });

  describe('POST /v1/accounts', () => {
    it('creates a pending account and returns the TOTP enrolment once', async () => {
      const { app, clock } = await make();
      const f = as('Alice_1');
      const res = await beginSignup(app, clock, f);
      expect(res.status).toBe(200);
      expect(Object.keys(res.body)).toEqual(['totp']);
      expect(res.body.totp.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(res.body.totp.otpauthUri.startsWith('otpauth://totp/Orbit:alice_1?secret=')).toBe(true);
      expect(res.body.totp.otpauthUri).toContain(`secret=${res.body.totp.secret}&`);

      const { rows } = await db.pool.query('SELECT * FROM accounts');
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row.username).toBe('alice_1');
      expect(row.state).toBe('pending');
      expect(row.pending_expires_at).toBe(clock.now() + 3600000);
      expect(row.created_at).toBe(clock.now());
      expect(Buffer.compare(row.salt, Buffer.from(f.salt))).toBe(0);
      expect(Buffer.compare(row.identity_key, Buffer.from(f.identity.signing.publicKey))).toBe(0);
      expect(Buffer.compare(row.password_verifier, Buffer.from(f.authKey))).not.toBe(0);
      expect(row.kdf_salt).toHaveLength(16);
      expect(row.recovery_verifier).toHaveLength(32);
      expect(Buffer.compare(row.recovery_verifier, Buffer.from(f.recoveryAuthKey))).not.toBe(0);
      const secret = Buffer.from(base32Decode(res.body.totp.secret));
      expect(secret).toHaveLength(20);
      expect(row.totp_secret_enc.includes(secret)).toBe(false);
      expect(row.totp_secret_enc.length).toBe(24 + 20 + 16);
      expect(row.pending_totp_secret_enc).toBeNull();
    });

    it('rejects a reused challenge, a bad nonce, an expired challenge and a tampered challenge', async () => {
      const { app, clock } = await make();
      const c = http(app);
      const pow = await solved(app);
      expect((await c.post('/v1/accounts', accountBody(as('first_one'), pow))).status).toBe(200);
      const reused = await c.post('/v1/accounts', accountBody(as('second_one'), pow));
      expect(reused.status).toBe(400);
      expect(reused.body).toEqual({ error: 'invalid_pow' });

      const fresh = await solved(app);
      const bad = await c.post(
        '/v1/accounts',
        accountBody(as('third_one'), { challenge: fresh.challenge, nonce: failingNonce(fresh.challenge) }),
      );
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: 'invalid_pow' });

      const old = await solved(app);
      clock.advance(300000);
      const expired = await c.post('/v1/accounts', accountBody(as('fourth_one'), old));
      expect(expired.status).toBe(400);
      expect(expired.body).toEqual({ error: 'invalid_pow' });

      const t = await solved(app);
      const flipped = (t.challenge[10] === 'A' ? 'B' : 'A');
      const tampered = t.challenge.slice(0, 10) + flipped + t.challenge.slice(11);
      const res = await c.post('/v1/accounts', accountBody(as('fifth_one'), { challenge: tampered, nonce: t.nonce }));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_pow' });
      const { rows } = await db.pool.query('SELECT username FROM accounts');
      expect(rows.map((r) => r.username)).toEqual(['first_one']);
    });

    it('treats usernames case-insensitively and rejects other spellings (review focus 1)', async () => {
      const { app, clock } = await make();
      expect((await beginSignup(app, clock, as('Alice_1'))).status).toBe(200);
      for (const name of ['alice_1', 'ALICE_1']) {
        const res = await beginSignup(app, clock, as(name));
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: 'username_unavailable' });
      }
      for (const name of [' alice', 'alicé', 'ａｌｉｃｅ', 'al', 'a'.repeat(33), 'alice\n']) {
        const res = await beginSignup(app, clock, as(name));
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request' });
      }
      const { rows } = await db.pool.query('SELECT username FROM accounts');
      expect(rows.map((r) => r.username)).toEqual(['alice_1']);
    });

    it('lets an expired pending account be claimed again and removes the old row', async () => {
      const { app, clock } = await make();
      const first = as('carol_1');
      expect((await beginSignup(app, clock, first)).status).toBe(200);
      expect((await beginSignup(app, clock, as('carol_1'))).status).toBe(409);
      clock.advance(3600001);
      const second = { ...as('CAROL_1'), salt: new Uint8Array(16).fill(9) };
      expect((await beginSignup(app, clock, second)).status).toBe(200);
      const { rows } = await db.pool.query('SELECT salt, pending_expires_at FROM accounts WHERE username = $1', ['carol_1']);
      expect(rows).toHaveLength(1);
      expect(Buffer.compare(rows[0].salt, Buffer.from(second.salt))).toBe(0);
      expect(rows[0].pending_expires_at).toBe(clock.now() + 3600000);
    });

    it('does not let a sign-up claim an active username', async () => {
      const { app, clock } = await make();
      expect((await beginSignup(app, clock, as('dave_1'))).status).toBe(200);
      await db.pool.query(`UPDATE accounts SET state = 'active', pending_expires_at = NULL`);
      clock.advance(10 * 3600000);
      const res = await beginSignup(app, clock, as('dave_1'));
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'username_unavailable' });
    });

    it('answers identically for taken, pending and retired usernames', async () => {
      const { app, clock } = await make();
      expect((await beginSignup(app, clock, as('erin_1'))).status).toBe(200);
      const pending = await beginSignup(app, clock, as('erin_1'));
      await db.pool.query(`UPDATE accounts SET state = 'active', pending_expires_at = NULL`);
      const active = await beginSignup(app, clock, as('erin_1'));
      await db.pool.query('INSERT INTO retired_usernames (name_hmac, retired_at) VALUES ($1, $2)', [
        Buffer.from(retiredNameHmac(app.ctx.keys, 'ghost_1')),
        clock.now(),
      ]);
      const retired = await beginSignup(app, clock, as('Ghost_1'));
      for (const res of [pending, active, retired]) {
        expect(res.status).toBe(409);
        expect(JSON.stringify(res.body)).toBe('{"error":"username_unavailable"}');
      }
      const { rows } = await db.pool.query(`SELECT 1 FROM accounts WHERE username = 'ghost_1'`);
      expect(rows).toHaveLength(0);
    });

    it('gives exactly one 200 and four 409 for five parallel sign-ups of one name (review focus 3)', async () => {
      const { app } = await make();
      const pows = await Promise.all([1, 2, 3, 4, 5].map(() => solved(app)));
      const results = await Promise.all(
        pows.map((pow, i) =>
          http(app).post('/v1/accounts', accountBody({ ...as('racer_1'), salt: new Uint8Array(16).fill(i + 1) }, pow)),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
      for (const r of results.filter((x) => x.status === 409)) {
        expect(r.body).toEqual({ error: 'username_unavailable' });
      }
      const { rows } = await db.pool.query('SELECT 1 FROM accounts');
      expect(rows).toHaveLength(1);
    });

    it('also resolves parallel claims of an expired pending name to one winner', async () => {
      const { app, clock } = await make();
      expect((await beginSignup(app, clock, as('stale_1'))).status).toBe(200);
      clock.advance(3600001);
      const pows = await Promise.all([1, 2, 3, 4, 5].map(() => solved(app)));
      const results = await Promise.all(
        pows.map((pow) => http(app).post('/v1/accounts', accountBody(as('stale_1'), pow))),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    });

    it('rejects malformed binary fields before spending the challenge', async () => {
      const { app } = await make();
      const pow = await solved(app);
      const c = http(app);
      const body = accountBody(as('frank_1'), pow);
      // Right length, trailing bits set: not the canonical spelling.
      const res = await c.post('/v1/accounts', { ...body, authKey: toBase64Url(base.authKey).slice(0, 42) + 'B' });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
      expect((await c.post('/v1/accounts', body)).status).toBe(200);
    });

    it('rate-limits the sixth sign-up from one IP prefix in an hour', async () => {
      const { app, clock } = await make(5);
      const ip = '198.51.100.7';
      for (let i = 0; i < 5; i += 1) {
        expect((await beginSignup(app, clock, as(`rate_${i}`), { ip })).status).toBe(200);
      }
      const limited = await beginSignup(app, clock, as('rate_5'), { ip });
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'rate_limited' });
      const c = http(app);
      const pow = await solved(app);
      const direct = await c.post('/v1/accounts', accountBody(as('rate_6'), pow), undefined, { ip });
      expect(direct.status).toBe(429);
      expect(Number(direct.headers['retry-after'])).toBeGreaterThan(0);
      // Same /24 counts together; a different prefix is independent.
      expect((await beginSignup(app, clock, as('rate_7'), { ip: '198.51.100.99' })).status).toBe(429);
      expect((await beginSignup(app, clock, as('rate_8'), { ip: '203.0.113.5' })).status).toBe(200);
      clock.advance(3600001);
      expect((await beginSignup(app, clock, as('rate_9'), { ip })).status).toBe(200);
    });

    it('counts requests that fail validation', async () => {
      const { app } = await make(2);
      const c = http(app);
      const ip = '198.51.100.8';
      expect((await c.post('/v1/accounts', { nope: true }, undefined, { ip })).status).toBe(400);
      expect((await c.post('/v1/accounts', { nope: true }, undefined, { ip })).status).toBe(400);
      expect((await c.post('/v1/accounts', { nope: true }, undefined, { ip })).status).toBe(429);
    });
  });

  describe('sweepExpiredPending', () => {
    async function insert(username: string, state: 'pending' | 'active', expiresAt: number | null): Promise<void> {
      await db.pool.query(
        `INSERT INTO accounts (id, username, state, pending_expires_at, salt, password_verifier, kdf_salt,
           kdf_ops, kdf_mem, recovery_verifier, identity_key, totp_secret_enc, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $4, $4, 1, 8192, $4, $4, $4, 0)`,
        [username, state, expiresAt, Buffer.alloc(16)],
      );
    }

    it('removes only expired pending rows and returns their count', async () => {
      const now = 1_800_000_000_000;
      await insert('old_pending', 'pending', now - 1);
      await insert('old_pending2', 'pending', now - 1000);
      await insert('live_pending', 'pending', now + 1);
      await insert('an_active', 'active', null);
      expect(await sweepExpiredPending(db.pool, now)).toBe(2);
      const { rows } = await db.pool.query('SELECT username FROM accounts ORDER BY username');
      expect(rows.map((r) => r.username)).toEqual(['an_active', 'live_pending']);
      expect(await sweepExpiredPending(db.pool, now)).toBe(0);
    });

    it('runs on a 60 second timer started by buildApp and stopped on close', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const clock = new FakeClock();
        const app = await buildApp({
          config: testConfig(),
          pool: db.pool,
          hasher: createInlineHasher(),
          now: () => clock.now(),
          logStream: quiet(),
        });
        await insert('timer_old', 'pending', clock.now() - 1);
        await vi.advanceTimersByTimeAsync(59_999);
        expect((await db.pool.query('SELECT 1 FROM accounts')).rowCount).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(async () => {
          expect((await db.pool.query('SELECT 1 FROM accounts')).rowCount).toBe(0);
        });
        await app.close();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

/** A nonce that does not meet 4 bits for this challenge. */
function failingNonce(challenge: string): number {
  const raw = fromBase64Url(challenge);
  for (let n = 0; n < 1000; n += 1) {
    if (!verifyPow(raw, 4, n)) return n;
  }
  throw new Error('no failing nonce found');
}
