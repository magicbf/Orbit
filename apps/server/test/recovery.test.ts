import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  decryptBackup,
  derivePasswordAuthKey,
  fromBase64Url,
  generateIdentityKeyPair,
  randomBytes,
  signDeviceList,
  toBase64Url,
} from '@orbit/crypto';
import type { RecoveryFinishRequest, RecoveryStartResponse } from '@orbit/protocol';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { deriveServerKeys, recoveryVerifier, retiredNameHmac } from '../src/secrets';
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
  signedPreKeyWire,
  totpCode,
  type Fixture,
} from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

// Passes through; lets a test count how often the recovery key compare runs.
vi.mock('../src/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/secrets')>();
  return { ...actual, recoveryVerifier: vi.fn(actual.recoveryVerifier) };
});

const STEP_MS = 30_000;
const b = toBase64Url;
const INVALID = { error: 'invalid_credentials' };
const keys = deriveServerKeys(testConfig().masterKey);

describe('recovery-code reset', () => {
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

  /** Alice signed up (device 1) and logged in once more (device 2). */
  async function aliceWithTwoDevices() {
    const { app, clock } = await make();
    const first = await signUp(app, clock, alice);
    clock.advance(STEP_MS);
    const second = await login(app, alice, first.totpSecret, clock);
    expect(second.status).toBe(200);
    clock.advance(STEP_MS);
    return { app, clock, t1: first.token, t2: second.body.token as string, oldSecret: first.totpSecret };
  }

  /** A real deletion of Alice's account through `DELETE /v1/account`, with her sign-up secret's current code. */
  const removeAlice = (app: FastifyInstance, clock: FakeClock, token: string, secret: string) =>
    http(app).del('/v1/account', { authKey: b(alice.authKey), code: totpCode(secret, clock.now()) }, token);

  const startBody = (f: Fixture = alice, recoveryAuthKey = f.recoveryAuthKey) => ({
    username: f.username,
    recoveryAuthKey: b(recoveryAuthKey),
  });

  const start = (app: FastifyInstance, body: object = startBody(), ip?: string) =>
    http(app).post('/v1/recovery/start', body, undefined, ip === undefined ? {} : { ip });

  const finish = (app: FastifyInstance, body: object, ip?: string) =>
    http(app).post('/v1/recovery/finish', body, undefined, ip === undefined ? {} : { ip });

  /** One real client-side Argon2id run for the whole file: the replacement password most tests send. */
  let cachedNew: { salt: Uint8Array; authKey: Uint8Array } | undefined;
  function newCredentials() {
    if (cachedNew === undefined) {
      const salt = randomBytes(16);
      cachedNew = { salt, authKey: derivePasswordAuthKey('a brand new password', salt) };
    }
    return cachedNew;
  }

  /** A valid finish request for the state `started` describes; `over` replaces fields. */
  function finishBody(
    started: RecoveryStartResponse,
    clock: FakeClock,
    over: Partial<RecoveryFinishRequest> = {},
    nextDeviceId = 3,
    f: Fixture = alice,
  ): RecoveryFinishRequest {
    return {
      username: f.username,
      recoveryAuthKey: b(f.recoveryAuthKey),
      newSalt: b(newCredentials().salt),
      newAuthKey: b(newCredentials().authKey),
      code: totpCode(started.totp.secret, clock.now()),
      signedPreKey: signedPreKeyWire(f, 7),
      oneTimePreKeys: oneTimePreKeysWire(1, 5),
      signedDeviceList: signedListWire(f, started.deviceListVersion + 1, [nextDeviceId]),
      backup: backupWire(f, randomBytes(48)),
      backupBaseVersion: started.backupVersion,
      ...over,
    };
  }

  /** A well-formed code that matches none of the three accepted steps for the pending secret. */
  function wrongCode(s: RecoveryStartResponse, clock: FakeClock): string {
    const valid = [-1, 0, 1].map((d) => totpCode(s.totp.secret, clock.now() + d * STEP_MS));
    for (let n = 0; ; n += 1) {
      const candidate = String(n).padStart(6, '0');
      if (!valid.includes(candidate)) return candidate;
    }
  }

  async function started(app: FastifyInstance, f: Fixture = alice): Promise<RecoveryStartResponse> {
    const res = await start(app, startBody(f));
    expect(res.status).toBe(200);
    return res.body;
  }

  const row = async () =>
    (
      await db.pool.query(
        `SELECT salt, password_verifier, kdf_salt, totp_secret_enc, pending_totp_secret_enc, last_totp_step,
                backup, backup_version, device_list_version, device_list_ids, next_device_id, recovery_verifier
           FROM accounts WHERE username = $1`,
        [alice.username.toLowerCase()],
      )
    ).rows[0];

  const counts = async () => ({
    devices: Number((await db.pool.query('SELECT count(*) FROM devices')).rows[0].count),
    prekeys: Number((await db.pool.query('SELECT count(*) FROM one_time_prekeys')).rows[0].count),
  });

  /** Holds the account row lock from another connection; `release` commits and unblocks. */
  async function holdRowLock() {
    const client = await db.pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM accounts WHERE username = $1 FOR UPDATE', [alice.username.toLowerCase()]);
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
    throw new Error(`fewer than ${n} backends blocked on the row lock`);
  }

  describe('full flow', () => {
    it('starts with the next device id that finish then accepts', async () => {
      const { app, clock } = await make();
      await signUp(app, clock, alice);
      const s = await started(app);
      const [{ next_device_id }] = (await db.pool.query('SELECT next_device_id FROM accounts')).rows;
      expect(s.nextDeviceId).toBe(next_device_id);
      clock.advance(STEP_MS);
      const res = await finish(app, finishBody(s, clock, {}, s.nextDeviceId));
      expect(res.status).toBe(200);
      expect(res.body.deviceId).toBe(s.nextDeviceId);
    });

    it('clears the delivery token hash', async () => {
      const { app, clock, t1 } = await aliceWithTwoDevices();
      const put = await http(app).put('/v1/account/delivery-token', { token: b(randomBytes(16)) }, t1);
      expect(put.status).toBe(204);
      const s = await started(app);
      clock.advance(STEP_MS);
      expect((await finish(app, finishBody(s, clock, {}, s.nextDeviceId))).status).toBe(200);
      const { rows } = await db.pool.query('SELECT delivery_token_hash FROM accounts');
      expect(rows[0].delivery_token_hash).toBeNull();
    });

    it('resets the password and authenticator and ends every old session', async () => {
      const { app, clock, t1, t2, oldSecret } = await aliceWithTwoDevices();
      const payload = randomBytes(48);
      // Alice's backup, as uploaded at sign-up, holds a known payload for this test.
      await db.pool.query('UPDATE accounts SET backup = $2 WHERE username = $1', [
        alice.username.toLowerCase(),
        Buffer.from(fromBase64Url(backupWire(alice, payload))),
      ]);
      const before = await row();

      const res = await start(app);
      expect(res.status).toBe(200);
      const s: RecoveryStartResponse = res.body;
      expect(Object.keys(res.body).sort()).toEqual(['backup', 'backupVersion', 'deviceListVersion', 'nextDeviceId', 'totp']);
      expect(s.totp.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(s.totp.secret).not.toBe(oldSecret);
      expect(s.totp.otpauthUri).toBe(
        `otpauth://totp/Orbit:alice_14?secret=${s.totp.secret}&issuer=Orbit&algorithm=SHA1&digits=6&period=30`,
      );
      expect(s.backupVersion).toBe(1);
      expect(s.deviceListVersion).toBe(1);
      expect(decryptBackup(alice.backupKey, fromBase64Url(s.backup))).toEqual(payload);

      // Start changes nothing but the pending secret.
      const mid = await row();
      expect(mid.pending_totp_secret_enc).not.toBeNull();
      expect({ ...mid, pending_totp_secret_enc: null }).toEqual({ ...before, pending_totp_secret_enc: null });
      expect((await http(app).get('/v1/devices', undefined, t1)).status).toBe(200);

      const { salt: newSalt, authKey: newAuthKey } = newCredentials();
      const newBackup = backupWire(alice, randomBytes(48));
      const body = finishBody(s, clock, {
        newSalt: b(newSalt),
        newAuthKey: b(newAuthKey),
        backup: newBackup,
      });
      const done = await finish(app, body);
      expect(done.status).toBe(200);
      expect(Object.keys(done.body).sort()).toEqual(['deviceId', 'token']);
      expect(done.body.deviceId).toBe(3);
      const t3: string = done.body.token;
      expect(t3).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const after = await row();
      expect(after.pending_totp_secret_enc).toBeNull();
      expect(after.totp_secret_enc).toEqual(mid.pending_totp_secret_enc);
      expect(after.backup_version).toBe(2);
      expect(new Uint8Array(after.backup)).toEqual(fromBase64Url(newBackup));
      expect(after.device_list_version).toBe(2);
      expect(after.device_list_ids).toEqual([3]);
      expect(after.next_device_id).toBe(4);
      expect(after.recovery_verifier).toEqual(before.recovery_verifier);
      // One device row and its prekeys remain; nothing is left of the old ones.
      expect(await counts()).toEqual({ devices: 1, prekeys: 5 });

      // The old password no longer logs in, with either authenticator.
      clock.advance(STEP_MS);
      const oldPw = await login(app, alice, s.totp.secret, clock);
      expect(oldPw.status).toBe(401);
      expect(oldPw.body).toEqual(INVALID);
      clock.advance(STEP_MS);
      // The new password with the new secret does; with the old secret it does not.
      const withOldSecret = await login(app, { ...alice, authKey: newAuthKey }, oldSecret, clock);
      expect(withOldSecret.status).toBe(401);
      expect(withOldSecret.body).toEqual(INVALID);
      const fresh = await login(app, { ...alice, authKey: newAuthKey }, s.totp.secret, clock);
      expect(fresh.status).toBe(200);
      expect(fresh.body.deviceId).toBe(4);

      // Every old token is dead, including for writes (the tokens were the device rows).
      for (const token of [t1, t2]) {
        for (const res of [
          await http(app).get('/v1/devices', undefined, token),
          await http(app).get('/v1/backup', undefined, token),
          await http(app).put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(50, 2) }, token),
          await http(app).del('/v1/devices/3', undefined, token),
        ]) {
          expect(res.status).toBe(401);
          expect(res.body).toEqual(INVALID);
        }
      }

      // The device list continues from the stored version and names only the new device.
      const devices = await http(app).get('/v1/devices', undefined, t3);
      expect(devices.status).toBe(200);
      expect(devices.body.devices.map((d: { id: number }) => d.id)).toEqual([3, 4]);
      expect(devices.body.deviceListVersion).toBe(2);
      expect(devices.body.deviceList).toEqual(body.signedDeviceList);
      const backup = await http(app).get('/v1/backup', undefined, t3);
      expect(backup.body).toEqual({ backup: newBackup, version: 2 });

      // The recovery code is still valid and the account can reset again (id 5, list version 3).
      const again = await started(app);
      expect(again.deviceListVersion).toBe(2);
      expect(again.backupVersion).toBe(2);
      clock.advance(STEP_MS);
      const second = await finish(app, finishBody(again, clock, {}, 5));
      expect(second.status).toBe(200);
      expect(second.body.deviceId).toBe(5);
      expect((await http(app).get('/v1/devices', undefined, t3)).status).toBe(401);
    });
  });

  describe('POST /v1/recovery/start failures', () => {
    it('gives the same 401 for a wrong key, unknown, pending, retired and invalid usernames', async () => {
      const { app, clock } = await make();
      await signUp(app, clock, alice);
      const bob = await makeFixture('bob_pending');
      await beginSignup(app, clock, bob);
      await db.pool.query('INSERT INTO retired_usernames (name_hmac, retired_at) VALUES ($1, 0)', [
        Buffer.from(retiredNameHmac(keys, 'gone_14')),
      ]);
      const wrong = randomBytes(32);
      const bodies = [
        startBody(alice, wrong),
        startBody({ ...alice, username: 'nobody_14' }),
        startBody(bob),
        startBody({ ...alice, username: 'gone_14' }),
        startBody({ ...alice, username: 'not a name!' }),
        startBody({ ...alice, username: 'Klice_14' }),
        startBody({ ...alice, username: '' }),
      ];
      for (const body of bodies) {
        const res = await start(app, body);
        expect(res.status).toBe(401);
        expect(JSON.stringify(res.body)).toBe(JSON.stringify(INVALID));
      }
      // Nothing was stored for any of them.
      expect((await row()).pending_totp_secret_enc).toBeNull();
    });

    it('gives 401 for an account that was really deleted', async () => {
      const { app, clock, t1, oldSecret } = await aliceWithTwoDevices();
      expect((await start(app)).status).toBe(200);
      expect((await removeAlice(app, clock, t1, oldSecret)).status).toBe(204);
      const res = await start(app);
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).toBe(JSON.stringify(INVALID));
    });

    it('counts failures per username and gives 429 for the right key after ten', async () => {
      const { app, clock } = await make();
      await signUp(app, clock, alice);
      for (let i = 0; i < 10; i += 1) {
        expect((await start(app, startBody(alice, randomBytes(32)))).status).toBe(401);
      }
      const limited = await start(app);
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'rate_limited' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await row()).pending_totp_secret_enc).toBeNull();
    });

    it('counts unknown usernames the same way', async () => {
      const { app } = await make();
      const ghost = { ...alice, username: 'ghost_14' };
      for (let i = 0; i < 10; i += 1) expect((await start(app, startBody(ghost))).status).toBe(401);
      const limited = await start(app, startBody(ghost));
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'rate_limited' });
    });

    it('counts per IP prefix across usernames', async () => {
      const { app, clock } = await make();
      await signUp(app, clock, alice);
      for (let i = 0; i < 30; i += 1) {
        const body = startBody({ ...alice, username: `ghost_${i}` });
        expect((await start(app, body, '10.7.7.1')).status).toBe(401);
      }
      expect((await start(app, startBody(), '10.7.7.2')).status).toBe(429);
      expect((await start(app, startBody(), '10.8.8.1')).status).toBe(200);
    });

    it('does not count successes, and a bad key is rejected before any lookup as 400', async () => {
      const { app, clock } = await make();
      await signUp(app, clock, alice);
      for (let i = 0; i < 12; i += 1) expect((await start(app)).status).toBe(200);
      for (const recoveryAuthKey of ['AAAA', `${b(randomBytes(32))}=`, 'é'.repeat(43), 42]) {
        const res = await start(app, { username: alice.username, recoveryAuthKey });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request' });
      }
      expect((await start(app)).status).toBe(200);
    });
  });

  describe('start overwrites and keeps everything else', () => {
    it('start twice: the first secret no longer works', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const first = await started(app);
      const second = await started(app);
      expect(second.totp.secret).not.toBe(first.totp.secret);
      const stale = await finish(app, finishBody(first, clock));
      expect(stale.status).toBe(401);
      expect(stale.body).toEqual(INVALID);
      expect((await row()).device_list_version).toBe(1);
      const ok = await finish(app, finishBody(second, clock));
      expect(ok.status).toBe(200);
    });

    it('finish without a prior start is 401', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const fake: RecoveryStartResponse = {
        totp: { secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', otpauthUri: '' },
        backup: '',
        backupVersion: 1,
        deviceListVersion: 1,
        nextDeviceId: 3,
      };
      const res = await finish(app, finishBody(fake, clock));
      expect(res.status).toBe(401);
      expect(res.body).toEqual(INVALID);
      expect((await row()).device_list_version).toBe(1);
      expect(await counts()).toEqual({ devices: 2, prekeys: 20 });
    });
  });

  describe('POST /v1/recovery/finish failures', () => {
    it('gives the same 401 for wrong key, unknown, pending, retired and invalid usernames', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      const bob = await makeFixture('bob_pending');
      await beginSignup(app, clock, bob);
      await db.pool.query('INSERT INTO retired_usernames (name_hmac, retired_at) VALUES ($1, 0)', [
        Buffer.from(retiredNameHmac(keys, 'gone_14')),
      ]);
      const bodies = [
        finishBody(s, clock, { recoveryAuthKey: b(randomBytes(32)) }),
        finishBody(s, clock, { username: 'nobody_14', signedDeviceList: signedListWire({ ...alice, username: 'nobody_14' }, 2, [3]) }),
        finishBody(s, clock, { username: 'bob_pending', signedDeviceList: signedListWire(bob, 2, [3]) }),
        finishBody(s, clock, { username: 'gone_14', signedDeviceList: signedListWire({ ...alice, username: 'gone_14' }, 2, [3]) }),
        finishBody(s, clock, { username: 'not a name!' }),
      ];
      for (const body of bodies) {
        const res = await finish(app, body);
        expect(res.status).toBe(401);
        expect(JSON.stringify(res.body)).toBe(JSON.stringify(INVALID));
      }
      // The real account is untouched and its pending secret is still there.
      const r = await row();
      expect(r.pending_totp_secret_enc).not.toBeNull();
      expect(await counts()).toEqual({ devices: 2, prekeys: 20 });
    });

    it('gives 401 for an account that was really deleted after its recovery was started', async () => {
      const { app, clock, t1, oldSecret } = await aliceWithTwoDevices();
      const s = await started(app);
      expect((await removeAlice(app, clock, t1, oldSecret)).status).toBe(204);
      clock.advance(STEP_MS);
      const res = await finish(app, finishBody(s, clock));
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).toBe(JSON.stringify(INVALID));
      expect(await counts()).toEqual({ devices: 0, prekeys: 0 });
    });

    it('counts failed attempts and gives 429 for the right key after ten', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      for (let i = 0; i < 10; i += 1) {
        const res = await finish(app, finishBody(s, clock, { recoveryAuthKey: b(randomBytes(32)) }));
        expect(res.status).toBe(401);
      }
      const limited = await finish(app, finishBody(s, clock));
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'rate_limited' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await row()).device_list_version).toBe(1);
    });

    // Each case fails after the recovery key and code are right, or on the code itself.
    const failing: Array<{
      name: string;
      status: number;
      error: string;
      body: (s: RecoveryStartResponse, clock: FakeClock) => Partial<RecoveryFinishRequest>;
    }> = [
      {
        name: 'a wrong code',
        status: 401,
        error: 'invalid_credentials',
        body: (s, clock) => ({ code: wrongCode(s, clock) }),
      },
      {
        name: 'a list at the wrong version',
        status: 409,
        error: 'stale_device_list',
        body: () => ({ signedDeviceList: signedListWire(alice, 3, [3]) }),
      },
      {
        name: 'a list at the current version',
        status: 409,
        error: 'stale_device_list',
        body: () => ({ signedDeviceList: signedListWire(alice, 1, [3]) }),
      },
      {
        name: 'a list that also names an old device',
        status: 400,
        error: 'invalid_request',
        body: () => ({ signedDeviceList: signedListWire(alice, 2, [1, 3]) }),
      },
      {
        name: 'a list naming a reused device id',
        status: 400,
        error: 'invalid_request',
        body: () => ({ signedDeviceList: signedListWire(alice, 2, [2]) }),
      },
      {
        name: 'a list signed by another identity',
        status: 422,
        error: 'bad_signature',
        body: () => {
          const other = signDeviceList(generateIdentityKeyPair(), { username: 'alice_14', version: 2, deviceIds: [3] });
          return {
            signedDeviceList: { username: 'alice_14', version: 2, deviceIds: [3], signature: b(other.signature) },
          };
        },
      },
      {
        name: 'a signed prekey signed by another identity',
        status: 422,
        error: 'bad_signature',
        body: () => ({ signedPreKey: signedPreKeyWire({ ...alice, identity: generateIdentityKeyPair() }, 7) }),
      },
      {
        name: 'a list for another username',
        status: 400,
        error: 'invalid_request',
        body: () => ({ signedDeviceList: signedListWire({ ...alice, username: 'someone_else' }, 2, [3]) }),
      },
      {
        name: 'a stale backupBaseVersion',
        status: 409,
        error: 'version_conflict',
        body: () => ({ backupBaseVersion: 0 }),
      },
      {
        name: 'a backupBaseVersion in the future',
        status: 409,
        error: 'version_conflict',
        body: () => ({ backupBaseVersion: 2 }),
      },
    ];

    for (const c of failing) {
      it(`fails and changes nothing for ${c.name}; a retry with fixed input succeeds`, async () => {
        const { app, clock, t1, t2 } = await aliceWithTwoDevices();
        const s = await started(app);
        const before = await row();
        const res = await finish(app, finishBody(s, clock, c.body(s, clock)));
        expect(res.status).toBe(c.status);
        expect(res.body).toEqual({ error: c.error });
        // Nothing changed, the pending secret and the last used step included.
        expect(await row()).toEqual(before);
        expect(await counts()).toEqual({ devices: 2, prekeys: 20 });
        expect((await http(app).get('/v1/devices', undefined, t1)).status).toBe(200);
        expect((await http(app).get('/v1/devices', undefined, t2)).status).toBe(200);
        const retry = await finish(app, finishBody(s, clock));
        expect(retry.status).toBe(200);
        expect(retry.body.deviceId).toBe(3);
      });
    }

    it('the old password still logs in after a failed finish', async () => {
      const { app, clock, oldSecret } = await aliceWithTwoDevices();
      const s = await started(app);
      const res = await finish(app, finishBody(s, clock, { backupBaseVersion: 0 }));
      expect(res.status).toBe(409);
      const ok = await login(app, alice, oldSecret, clock);
      expect(ok.status).toBe(200);
      expect(ok.body.deviceId).toBe(3);
    });

    it('does not count conflicts as credential failures, but does count wrong codes', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      for (let i = 0; i < 12; i += 1) {
        const res = await finish(app, finishBody(s, clock, { backupBaseVersion: 0 }));
        expect(res.status).toBe(409);
      }
      for (let i = 0; i < 10; i += 1) {
        const res = await finish(app, finishBody(s, clock, { code: wrongCode(s, clock) }));
        expect(res.status).toBe(401);
      }
      expect((await finish(app, finishBody(s, clock))).status).toBe(429);
    });

    it('cheap shape errors are 400 for any account; heavy decoding errors are 400 only for the owner', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      const cheap: Array<Partial<RecoveryFinishRequest>> = [
        { newSalt: b(randomBytes(15)) },
        { newSalt: `${b(randomBytes(16))}=` },
        { newAuthKey: b(randomBytes(33)) },
        { recoveryAuthKey: 'AAAA' },
        { oneTimePreKeys: oneTimePreKeysWire(1, 101) },
        { signedPreKey: { id: 1, publicKey: b(randomBytes(31)), signature: b(randomBytes(64)) } },
        { backupBaseVersion: Number.MAX_SAFE_INTEGER + 2 },
        { code: ' 123456' },
        { code: '12345' },
        { code: 123456 as unknown as string },
      ];
      const heavy: Array<Partial<RecoveryFinishRequest>> = [
        { backup: 'AAAA' },
        { backup: b(new Uint8Array([2, ...randomBytes(60)])) },
        { backup: b(new Uint8Array([1, ...randomBytes(10)])) },
        { oneTimePreKeys: [{ id: 1, publicKey: b(randomBytes(32)) }, { id: 1, publicKey: b(randomBytes(32)) }] },
      ];
      const nobody = {
        username: 'nobody_14',
        signedDeviceList: signedListWire({ ...alice, username: 'nobody_14' }, 2, [3]),
      };
      for (const over of cheap) {
        for (const extra of [{}, nobody]) {
          const res = await finish(app, finishBody(s, clock, { ...over, ...extra }));
          expect(res.status, JSON.stringify(Object.keys(over))).toBe(400);
          expect(res.body).toEqual({ error: 'invalid_request' });
        }
      }
      for (const over of heavy) {
        // The owner (right key, valid code) gets 400, and it is not counted as a failure.
        const owner = await finish(app, finishBody(s, clock, over));
        expect(owner.status, JSON.stringify(Object.keys(over))).toBe(400);
        expect(owner.body).toEqual({ error: 'invalid_request' });
        // Anyone else gets the uniform 401, before any of the decoding.
        const other = await finish(app, finishBody(s, clock, { ...over, ...nobody }));
        expect(other.status).toBe(401);
        expect(other.body).toEqual(INVALID);
        const wrongKey = await finish(app, finishBody(s, clock, { ...over, recoveryAuthKey: b(randomBytes(32)) }));
        expect(wrongKey.status).toBe(401);
        expect(wrongKey.body).toEqual(INVALID);
      }
      const raw = (payload: string, contentType = 'application/json') =>
        app.inject({
          method: 'POST',
          url: '/v1/recovery/finish',
          headers: { 'content-type': contentType },
          payload,
        });
      expect((await raw('{nope')).statusCode).toBe(400);
      expect((await raw('null')).statusCode).toBe(400);
      expect((await raw('[]')).statusCode).toBe(400);
      expect((await raw('x', 'text/plain')).statusCode).toBe(400);
      expect((await raw('x'.repeat(70_000))).statusCode).toBe(400);
      // The owner's 400s were not counted (only the 4 non-owner and 4 wrong-key 401s were).
      expect((await finish(app, finishBody(s, clock))).status).toBe(200);
    });

    it('answers 429 before any heavy decoding once the username is limited', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      const ghost = (over: Partial<RecoveryFinishRequest> = {}) =>
        finishBody(s, clock, {
          username: 'ghost_14',
          signedDeviceList: signedListWire({ ...alice, username: 'ghost_14' }, 2, [3]),
          ...over,
        });
      for (let i = 0; i < 10; i += 1) expect((await finish(app, ghost({ backup: 'AAAA' }))).status).toBe(401);
      const limited = await finish(app, ghost({ backup: 'AAAA' }));
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ error: 'rate_limited' });
    });

    it('answers 413 with the standard body for a body over 6 MiB, echoing nothing', async () => {
      const { app } = await make();
      const marker = 'ZZZ_MARKER_ZZZ';
      const res = await app.inject({
        method: 'POST',
        url: '/v1/recovery/finish',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ username: marker, pad: 'x'.repeat(6_291_456) }),
      });
      expect(res.statusCode).toBe(413);
      expect(JSON.parse(res.body)).toEqual({ error: 'too_large' });
      expect(res.body).not.toContain(marker);
      expect(logs.join('')).not.toContain(marker);
    });

    it('runs the recovery key compare exactly once for every kind of non-owner', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      const bob = await makeFixture('bob_pending');
      await beginSignup(app, clock, bob);
      await db.pool.query('INSERT INTO retired_usernames (name_hmac, retired_at) VALUES ($1, 0)', [
        Buffer.from(retiredNameHmac(keys, 'gone_14')),
      ]);
      const calls = vi.mocked(recoveryVerifier);
      const names = ['nobody_14', 'bob_pending', 'gone_14', 'not a name!', alice.username];
      for (const name of names) {
        const wrongKey = name === alice.username ? b(randomBytes(32)) : b(alice.recoveryAuthKey);
        calls.mockClear();
        const st = await start(app, { username: name, recoveryAuthKey: wrongKey });
        expect(st.status, name).toBe(401);
        expect(calls, `start ${name}`).toHaveBeenCalledTimes(1);

        calls.mockClear();
        const fin = await finish(
          app,
          finishBody(s, clock, {
            username: name,
            recoveryAuthKey: wrongKey,
            signedDeviceList: signedListWire({ ...alice, username: name.toLowerCase() }, 2, [3]),
          }),
        );
        expect(fin.status, name).toBe(401);
        expect(calls, `finish ${name}`).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('atomicity and races', () => {
    it('rolls back the consumed TOTP step when the locked re-check fails', async () => {
      const { app, clock, t1 } = await aliceWithTwoDevices();
      const s = await started(app);
      const lock = await holdRowLock();
      const pending = finish(app, finishBody(s, clock));
      await waitForBlocked(1);
      // While the finish waits, a backup write moves the version it was built against.
      await lock.client.query('UPDATE accounts SET backup_version = backup_version + 1 WHERE username = $1', [
        alice.username.toLowerCase(),
      ]);
      const before = await row();
      await lock.release();
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'version_conflict' });
      const after = await row();
      // Only the concurrent backup write landed: the finish's step, secret and devices are untouched.
      expect(after).toEqual({ ...before, backup_version: before.backup_version + 1 });
      expect(after.pending_totp_secret_enc).not.toBeNull();
      expect(await counts()).toEqual({ devices: 2, prekeys: 20 });
      expect((await http(app).get('/v1/devices', undefined, t1)).status).toBe(200);
    });

    const lockedRechecks = [
      { column: 'recovery_verifier', value: Buffer.alloc(32, 9), status: 401, error: 'invalid_credentials' },
      { column: 'device_list_version', value: 5, status: 409, error: 'stale_device_list' },
      { column: 'next_device_id', value: 9, status: 400, error: 'invalid_request' },
    ] as const;
    for (const c of lockedRechecks) {
      it(`re-checks ${c.column} under the lock and rolls back`, async () => {
        const { app, clock, t1 } = await aliceWithTwoDevices();
        const s = await started(app);
        const lock = await holdRowLock();
        const pending = finish(app, finishBody(s, clock));
        await waitForBlocked(1);
        // Changed while the finish waits, after it passed its unlocked checks.
        await lock.client.query(`UPDATE accounts SET ${c.column} = $2 WHERE username = $1`, [
          alice.username.toLowerCase(),
          c.value,
        ]);
        await lock.release();
        const changed = await row();
        const res = await pending;
        expect(res.status).toBe(c.status);
        expect(res.body).toEqual({ error: c.error });
        // Only that change landed; the finish's step, secret, list and devices are untouched.
        expect(await row()).toEqual(changed);
        expect(changed.pending_totp_secret_enc).not.toBeNull();
        expect(await counts()).toEqual({ devices: 2, prekeys: 20 });
        expect((await http(app).get('/v1/devices', undefined, t1)).status).toBe(200);
      });
    }

    it('a start that lands while finish waits for the lock replaces the secret the finish used', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      const lock = await holdRowLock();
      const pending = finish(app, finishBody(s, clock));
      await waitForBlocked(1);
      const newer = start(app);
      await waitForBlocked(2);
      await lock.release();
      const [fin, st] = await Promise.all([pending, newer]);
      // Either order is serial: finish first (200) and start then sets a fresh pending secret,
      // or start first and finish fails on the replaced secret.
      expect([200, 401]).toContain(fin.status);
      expect(st.status).toBe(200);
      const r = await row();
      expect(r.pending_totp_secret_enc).not.toBeNull();
      if (fin.status === 401) expect(await counts()).toEqual({ devices: 2, prekeys: 20 });
      else expect(await counts()).toEqual({ devices: 1, prekeys: 5 });
    });

    it('two parallel finishes with the same input: exactly one 200', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      const body = finishBody(s, clock);
      const results = await Promise.all([finish(app, body), finish(app, body)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
      expect(results.find((r) => r.status === 401)?.body).toEqual(INVALID);
      expect(await counts()).toEqual({ devices: 1, prekeys: 5 });
      expect((await row()).device_list_ids).toEqual([3]);
    });

    it('two finishes both blocked on the row lock: exactly one 200', async () => {
      const { app, clock } = await aliceWithTwoDevices();
      const s = await started(app);
      const lock = await holdRowLock();
      const a = finish(app, finishBody(s, clock));
      const c = finish(app, finishBody(s, clock));
      await waitForBlocked(2);
      await lock.release();
      const results = await Promise.all([a, c]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
      const r = await row();
      expect(r.device_list_ids).toEqual([3]);
      expect(r.next_device_id).toBe(4);
      expect(r.backup_version).toBe(2);
      expect(r.device_list_version).toBe(2);
      expect(await counts()).toEqual({ devices: 1, prekeys: 5 });
    });
  });

  describe('logging', () => {
    it('never logs bodies, keys, secrets, codes, backups or tokens', async () => {
      const { app, clock, t1 } = await aliceWithTwoDevices();
      const wrong = randomBytes(32);
      expect((await start(app, startBody(alice, wrong))).status).toBe(401);
      const s = await started(app);
      const bad = finishBody(s, clock, { backupBaseVersion: 0 });
      const wrongKey = finishBody(s, clock, { recoveryAuthKey: b(wrong) });
      const good = finishBody(s, clock);
      expect((await finish(app, bad)).status).toBe(409);
      expect((await finish(app, wrongKey)).status).toBe(401);
      const done = await finish(app, good);
      expect(done.status).toBe(200);
      const secrets = [
        t1,
        done.body.token,
        b(wrong),
        b(alice.recoveryAuthKey),
        s.totp.secret,
        s.backup,
        good.newSalt,
        good.newAuthKey,
        good.backup,
        good.signedPreKey.publicKey,
        good.signedDeviceList.signature,
        'alice_14',
      ];
      const text = logs.join('');
      expect(text).toContain('/v1/recovery/finish');
      expect(text).toContain('/v1/recovery/start');
      for (const secret of secrets) expect(text).not.toContain(secret);
    });
  });
});
