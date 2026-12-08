import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { derivePasswordAuthKey, deriveRecoveryKeys, generateRecoveryCode, randomBytes, toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { recoveryVerifier } from '../src/secrets';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { backupWire, login, makeFixture, signUp, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const STEP_MS = 30_000;
const b = toBase64Url;

describe('password change and recovery-code regeneration', () => {
  let db: TestDatabase;
  let alice: Fixture;
  const apps: FastifyInstance[] = [];
  let logs: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_14' };
  });
  beforeEach(async () => {
    logs = [];
    await db.pool.query('DELETE FROM accounts');
  });
  afterEach(async () => {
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

  const row = async () =>
    (
      await db.pool.query(
        `SELECT salt, password_verifier, kdf_salt, kdf_ops, kdf_mem, recovery_verifier, backup, backup_version
           FROM accounts WHERE username = $1`,
        [alice.username.toLowerCase()],
      )
    ).rows[0];

  /** The client-side half of a password change: a new salt and the key derived from it. */
  const newPassword = () => {
    const salt = randomBytes(16);
    return { salt, authKey: derivePasswordAuthKey(`new-${Math.random()}`, salt) };
  };

  describe('PUT /v1/password', () => {
    it('rejects requests without a valid token', async () => {
      const { app } = await make();
      const np = newPassword();
      const res = await http(app).put('/v1/password', {
        currentAuthKey: b(alice.authKey),
        newSalt: b(np.salt),
        newAuthKey: b(np.authKey),
      });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'invalid_credentials' });
    });

    it('answers 401 for a wrong current key, changes nothing and counts a failure', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const before = await row();
      const np = newPassword();
      const wrong = { currentAuthKey: b(randomBytes(32)), newSalt: b(np.salt), newAuthKey: b(np.authKey) };
      for (let i = 0; i < 10; i++) {
        const res = await http(app).put('/v1/password', wrong, token);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'invalid_credentials' });
      }
      expect(await row()).toEqual(before);
      // Ten recorded failures for this username: even the right key is now turned away.
      const limited = await http(app).put(
        '/v1/password',
        { ...wrong, currentAuthKey: b(alice.authKey) },
        token,
      );
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'rate_limited' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(await row()).toEqual(before);
    });

    it('does not count a successful change as a failure', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      let current = alice.authKey;
      for (let i = 0; i < 12; i++) {
        const np = newPassword();
        const res = await http(app).put(
          '/v1/password',
          { currentAuthKey: b(current), newSalt: b(np.salt), newAuthKey: b(np.authKey) },
          token,
        );
        expect(res.status).toBe(204);
        current = np.authKey;
      }
    });

    it('replaces salt and verifier: new salt served, old key fails to log in, new works, other tokens live on', async () => {
      const { app, clock } = await make();
      const s1 = await signUp(app, clock, alice);
      clock.advance(STEP_MS);
      const second = await login(app, alice, s1.totpSecret, clock);
      expect(second.status).toBe(200);
      const before = await row();

      const np = newPassword();
      const res = await http(app).put(
        '/v1/password',
        { currentAuthKey: b(alice.authKey), newSalt: b(np.salt), newAuthKey: b(np.authKey) },
        second.body.token,
      );
      expect(res.status).toBe(204);
      expect(res.body).toBeUndefined();

      const after = await row();
      expect(new Uint8Array(after.salt)).toEqual(np.salt);
      expect(after.password_verifier.equals(before.password_verifier)).toBe(false);
      expect(after.kdf_salt.equals(before.kdf_salt)).toBe(false);
      expect(after.kdf_ops).toBe(before.kdf_ops);
      expect(after.kdf_mem).toBe(before.kdf_mem);
      expect(after.recovery_verifier.equals(before.recovery_verifier)).toBe(true);
      expect(after.backup_version).toBe(before.backup_version);

      const salt = await http(app).post('/v1/auth/salt', { username: alice.username });
      expect(salt.body).toEqual({ salt: b(np.salt) });

      clock.advance(STEP_MS);
      const old = await login(app, alice, s1.totpSecret, clock);
      expect(old.status).toBe(401);
      clock.advance(STEP_MS);
      const fresh = await login(app, alice, s1.totpSecret, clock, { authKey: np.authKey });
      expect(fresh.status).toBe(200);

      // The first device and the one that made the change both still have working tokens.
      for (const token of [s1.token, second.body.token, fresh.body.token]) {
        expect((await http(app).get('/v1/devices', undefined, token)).status).toBe(200);
      }
    });

    it('lets exactly one of two parallel changes against the same current key win', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const one = newPassword();
      const two = newPassword();
      const call = (np: { salt: Uint8Array; authKey: Uint8Array }) =>
        http(app).put(
          '/v1/password',
          { currentAuthKey: b(alice.authKey), newSalt: b(np.salt), newAuthKey: b(np.authKey) },
          token,
        );
      const results = await Promise.all([call(one), call(two)]);
      expect(results.map((r) => r.status).sort()).toEqual([204, 401]);
      const winner = results[0]?.status === 204 ? one : two;
      expect(new Uint8Array((await row()).salt)).toEqual(winner.salt);
    });

    it('rejects malformed bodies with 400', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const np = newPassword();
      const good = { currentAuthKey: b(alice.authKey), newSalt: b(np.salt), newAuthKey: b(np.authKey) };
      const before = await row();
      for (const body of [
        {},
        { ...good, newSalt: b(randomBytes(15)) },
        { ...good, newSalt: b(randomBytes(17)) },
        { ...good, newAuthKey: b(randomBytes(31)) },
        { ...good, currentAuthKey: `${good.currentAuthKey}=` },
        { ...good, newAuthKey: 7 },
        { ...good, extra: 1 },
        // Non-canonical base64url: trailing bits set.
        { ...good, newSalt: `${good.newSalt.slice(0, -1)}B` },
      ]) {
        const res = await http(app).put('/v1/password', body, token);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request' });
      }
      expect(await row()).toEqual(before);
    });
  });

  describe('PUT /v1/recovery', () => {
    const fresh = () => {
      const recoveryCode = generateRecoveryCode();
      return { recoveryCode, ...deriveRecoveryKeys(recoveryCode) };
    };

    it('rejects requests without a valid token', async () => {
      const { app } = await make();
      const nr = fresh();
      const res = await http(app).put('/v1/recovery', {
        currentAuthKey: b(alice.authKey),
        newRecoveryAuthKey: b(nr.recoveryAuthKey),
        backup: backupWire({ ...alice, backupKey: nr.backupKey }),
        baseVersion: 1,
      });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'invalid_credentials' });
    });

    it('answers 401 for a wrong current key, changes nothing and counts a failure', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const before = await row();
      const nr = fresh();
      const body = {
        currentAuthKey: b(randomBytes(32)),
        newRecoveryAuthKey: b(nr.recoveryAuthKey),
        backup: backupWire({ ...alice, backupKey: nr.backupKey }),
        baseVersion: 1,
      };
      for (let i = 0; i < 10; i++) {
        const res = await http(app).put('/v1/recovery', body, token);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'invalid_credentials' });
      }
      expect(await row()).toEqual(before);
      const limited = await http(app).put('/v1/recovery', { ...body, currentAuthKey: b(alice.authKey) }, token);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(await row()).toEqual(before);
    });

    it('replaces verifier and backup together and bumps the backup version', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const before = await row();
      expect(new Uint8Array(before.recovery_verifier)).toEqual(recoveryVerifier(alice.recoveryAuthKey));

      const nr = fresh();
      const wire = backupWire({ ...alice, backupKey: nr.backupKey });
      const res = await http(app).put(
        '/v1/recovery',
        { currentAuthKey: b(alice.authKey), newRecoveryAuthKey: b(nr.recoveryAuthKey), backup: wire, baseVersion: 1 },
        token,
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ version: 2 });

      const after = await row();
      expect(new Uint8Array(after.recovery_verifier)).not.toEqual(recoveryVerifier(alice.recoveryAuthKey));
      expect(new Uint8Array(after.recovery_verifier)).toEqual(recoveryVerifier(nr.recoveryAuthKey));
      expect(after.backup_version).toBe(2);
      expect(b(new Uint8Array(after.backup))).toBe(wire);
      expect(await http(app).get('/v1/backup', undefined, token)).toMatchObject({ body: { backup: wire, version: 2 } });
      // The password verifier is not touched.
      expect(after.password_verifier.equals(before.password_verifier)).toBe(true);
    });

    it('answers 409 for a stale baseVersion and leaves verifier and backup unchanged', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const c = http(app);
      expect((await c.put('/v1/backup', { backup: backupWire(alice), baseVersion: 1 }, token)).status).toBe(200);
      const before = await row();
      const nr = fresh();
      for (const baseVersion of [1, 3]) {
        const res = await c.put(
          '/v1/recovery',
          {
            currentAuthKey: b(alice.authKey),
            newRecoveryAuthKey: b(nr.recoveryAuthKey),
            backup: backupWire({ ...alice, backupKey: nr.backupKey }),
            baseVersion,
          },
          token,
        );
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: 'version_conflict' });
      }
      expect(await row()).toEqual(before);
      expect(new Uint8Array(before.recovery_verifier)).toEqual(recoveryVerifier(alice.recoveryAuthKey));
    });

    it('does not accept a stale key after a password change', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const np = newPassword();
      expect(
        (
          await http(app).put(
            '/v1/password',
            { currentAuthKey: b(alice.authKey), newSalt: b(np.salt), newAuthKey: b(np.authKey) },
            token,
          )
        ).status,
      ).toBe(204);
      const nr = fresh();
      const res = await http(app).put(
        '/v1/recovery',
        {
          currentAuthKey: b(alice.authKey),
          newRecoveryAuthKey: b(nr.recoveryAuthKey),
          backup: backupWire({ ...alice, backupKey: nr.backupKey }),
          baseVersion: 1,
        },
        token,
      );
      expect(res.status).toBe(401);
    });

    it('rejects malformed boxes and fields with 400 and changes nothing', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const before = await row();
      const nr = fresh();
      const good = {
        currentAuthKey: b(alice.authKey),
        newRecoveryAuthKey: b(nr.recoveryAuthKey),
        backup: backupWire({ ...alice, backupKey: nr.backupKey }),
        baseVersion: 1,
      };
      const box = (total: number, first = 0x01) => {
        const x = new Uint8Array(total).fill(1);
        x[0] = first;
        return b(x);
      };
      for (const body of [
        {},
        { ...good, backup: box(64, 0x00) },
        { ...good, backup: box(40) },
        { ...good, backup: box(4 * 1024 * 1024 + 1) },
        { ...good, newRecoveryAuthKey: b(randomBytes(31)) },
        { ...good, baseVersion: -1 },
        { ...good, extra: 1 },
      ]) {
        const res = await http(app).put('/v1/recovery', body, token);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request' });
      }
      expect(await row()).toEqual(before);
    });

    it('carries a backup of 4 MiB and gives 413 above the 6 MiB request limit', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const nr = fresh();
      const big = new Uint8Array(4 * 1024 * 1024).fill(9);
      big[0] = 0x01;
      const ok = await http(app).put(
        '/v1/recovery',
        { currentAuthKey: b(alice.authKey), newRecoveryAuthKey: b(nr.recoveryAuthKey), backup: b(big), baseVersion: 1 },
        token,
      );
      expect(ok.status).toBe(200);
      const huge = await http(app).put(
        '/v1/recovery',
        {
          currentAuthKey: b(alice.authKey),
          newRecoveryAuthKey: b(nr.recoveryAuthKey),
          backup: 'A'.repeat(7 * 1024 * 1024),
          baseVersion: 2,
        },
        token,
      );
      expect(huge.status).toBe(413);
      expect(huge.body).toEqual({ error: 'too_large' });
    });
  });

  describe('logging', () => {
    it('never logs bodies, keys, salts, backups or the token for password and recovery requests', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      const c = http(app);
      const np = newPassword();
      const nr = deriveRecoveryKeys(generateRecoveryCode());
      const wrongKey = randomBytes(32);
      const newBackup = backupWire({ ...alice, backupKey: nr.backupKey });
      const secrets = [
        token,
        b(alice.authKey),
        b(wrongKey),
        b(np.salt),
        b(np.authKey),
        b(nr.recoveryAuthKey),
        newBackup,
      ];
      const password = (currentAuthKey: Uint8Array) => ({
        currentAuthKey: b(currentAuthKey),
        newSalt: b(np.salt),
        newAuthKey: b(np.authKey),
      });
      const recovery = (currentAuthKey: Uint8Array, baseVersion: number) => ({
        currentAuthKey: b(currentAuthKey),
        newRecoveryAuthKey: b(nr.recoveryAuthKey),
        backup: newBackup,
        baseVersion,
      });
      expect((await c.put('/v1/password', password(wrongKey), token)).status).toBe(401);
      expect((await c.put('/v1/recovery', recovery(wrongKey, 1), token)).status).toBe(401);
      expect((await c.put('/v1/recovery', recovery(alice.authKey, 1), token)).status).toBe(200);
      expect((await c.put('/v1/recovery', recovery(alice.authKey, 1), token)).status).toBe(409);
      expect((await c.put('/v1/password', password(alice.authKey), token)).status).toBe(204);
      const text = logs.join('');
      expect(text).toContain('/v1/password');
      for (const secret of secrets) expect(text).not.toContain(secret);
    });
  });
});
