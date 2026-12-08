import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  decryptBackup,
  deriveRecoveryKeys,
  derivePasswordAuthKey,
  encryptBackup,
  fromBase64Url,
  generateRecoveryCode,
  randomBytes,
  toBase64Url,
} from '@orbit/crypto';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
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
import { recoverAccount } from './helpers/flows';
import { http, type RequestOptions } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const STEP_MS = 30_000;
const b = toBase64Url;
const INVALID = { error: 'invalid_credentials' };

/** A well-formed code that matches none of the three accepted steps for `secret`. */
function wrongCode(secret: string, nowMs: number): string {
  const valid = [-1, 0, 1].map((d) => totpCode(secret, nowMs + d * STEP_MS));
  for (let n = 0; ; n += 1) {
    const candidate = String(n).padStart(6, '0');
    if (!valid.includes(candidate)) return candidate;
  }
}

describe('end-to-end scenario', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  let newAlice: Fixture;
  let resetCreds: { salt: Uint8Array; authKey: Uint8Array };
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_16' };
    bob = { ...(await makeFixture()), username: 'Bob_16' };
    // Alice's password after the change, and after the recovery reset.
    const salt = randomBytes(16);
    newAlice = { ...alice, salt, authKey: derivePasswordAuthKey('alice changes her password', salt) };
    const resetSalt = randomBytes(16);
    resetCreds = { salt: resetSalt, authKey: derivePasswordAuthKey('alice resets her password', resetSalt) };
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  it('takes Alice from sign-up to deletion while Bob is untouched, with no 5xx', async () => {
    // Every request line the server logs, to check afterwards that none was a 5xx.
    const lines: string[] = [];
    let pending = '';
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({
        write(chunk, _e, cb) {
          pending += String(chunk);
          const parts = pending.split('\n');
          pending = parts.pop() as string;
          lines.push(...parts);
          cb();
        },
      }),
    });
    apps.push(app);

    // Every response through `api` is checked for a 5xx as it arrives.
    const client = http(app);
    let calls = 0;
    const wrap =
      (m: 'get' | 'post' | 'put' | 'del') =>
      async (url: string, body?: unknown, token?: string, opts?: RequestOptions) => {
        const res = await client[m](url, body, token, opts);
        calls += 1;
        expect(res.status, `${m.toUpperCase()} ${url}`).toBeLessThan(500);
        return res;
      };
    const api = { get: wrap('get'), post: wrap('post'), put: wrap('put'), del: wrap('del') };

    const next = (): void => clock.advance(STEP_MS);
    const idsOf = (devices: { id: number }[]): number[] => devices.map((d) => d.id);
    const rows = async (sql: string, params: unknown[]) => (await db.pool.query(sql, params)).rows;
    const accountId = async (f: Fixture): Promise<string | undefined> =>
      (await rows('SELECT id FROM accounts WHERE username = $1', [f.username.toLowerCase()]))[0]?.id;
    const prekeyCount = async (f: Fixture, deviceId: number): Promise<number> =>
      (
        await rows('SELECT count(*)::int AS n FROM one_time_prekeys WHERE account_id = $1 AND device_id = $2', [
          await accountId(f),
          deviceId,
        ])
      )[0].n;

    // ---- Sign-up: Alice and Bob -------------------------------------------------------------
    const a = await signUp(app, clock, alice);
    expect(a.deviceId).toBe(1);
    const bo = await signUp(app, clock, bob);
    expect(bo.deviceId).toBe(1);

    // Bob gets a second device (id 2, which Alice will also have) and lists it.
    next();
    const bob2 = await login(app, bob, bo.totpSecret, clock);
    expect(bob2.status).toBe(200);
    expect(bob2.body.deviceId).toBe(2);
    const bobToken2: string = bob2.body.token;
    const bobList = await api.put('/v1/device-list', signedListWire(bob, 2, [1, 2]), bo.token);
    expect(bobList.status).toBe(200);
    const bobKeys = await api.put(
      '/v1/keys',
      { signedPreKey: signedPreKeyWire(bob, 2), oneTimePreKeys: oneTimePreKeysWire(1, 7) },
      bobToken2,
    );
    expect(bobKeys.body).toEqual({ oneTimePreKeys: 7 });

    // What Bob can see and what the database holds for him, taken once and compared after each phase.
    const bobView = async () => ({
      devices: (await api.get('/v1/devices', undefined, bo.token)).body,
      keys1: (await api.get('/v1/keys/count', undefined, bo.token)).body,
      keys2: (await api.get('/v1/keys/count', undefined, bobToken2)).body,
      backup: (await api.get('/v1/backup', undefined, bo.token)).body,
      db: {
        account: await rows('SELECT * FROM accounts WHERE username = $1', ['bob_16']),
        devices: await rows('SELECT * FROM devices WHERE account_id = $1 ORDER BY id', [await accountId(bob)]),
        prekeys: await rows('SELECT * FROM one_time_prekeys WHERE account_id = $1 ORDER BY device_id, id', [
          await accountId(bob),
        ]),
      },
    });
    const bobBefore = await bobView();
    expect(idsOf(bobBefore.devices.devices)).toEqual([1, 2]);
    expect(bobBefore.devices.deviceList).toMatchObject({ version: 2, deviceIds: [1, 2] });
    expect(bobBefore.keys1).toEqual({ oneTimePreKeys: 20 });
    expect(bobBefore.keys2).toEqual({ oneTimePreKeys: 7 });
    expect(bobBefore.db.prekeys).toHaveLength(27);
    const bobUnchanged = async (phase: string) => expect(await bobView(), `Bob after: ${phase}`).toEqual(bobBefore);

    expect((await api.get('/v1/health')).body).toEqual({ ok: true });

    // ---- Alice logs in on a phone ---------------------------------------------------------------
    next();
    const phone = await login(app, alice, a.totpSecret, clock);
    expect(phone.status).toBe(200);
    expect(phone.body.deviceId).toBe(2);
    const phoneToken: string = phone.body.token;
    expect(phoneToken).not.toBe(a.token);

    const seenByPhone = (await api.get('/v1/devices', undefined, phoneToken)).body;
    expect(idsOf(seenByPhone.devices)).toEqual([1, 2]);
    // The phone is not in the signed list, and has no prekeys, until the owner says so.
    expect(seenByPhone.deviceList).toMatchObject({ version: 1, deviceIds: [1] });
    expect((await api.get('/v1/keys/count', undefined, phoneToken)).body).toEqual({ oneTimePreKeys: 0 });
    expect((await api.get('/v1/keys/count', undefined, a.token)).body).toEqual({ oneTimePreKeys: 20 });
    await bobUnchanged('Alice logged in');

    // ---- Alice links it: a signed list [1, 2] ------------------------------------------------------
    const linked = await api.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), a.token);
    expect(linked.status).toBe(200);
    expect(linked.body).toEqual({ version: 2 });
    expect((await api.get('/v1/devices', undefined, phoneToken)).body.deviceList).toMatchObject({
      version: 2,
      deviceIds: [1, 2],
    });
    // A repeated version, and a device that does not exist, are refused and change nothing.
    const replay = await api.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), a.token);
    expect([replay.status, replay.body]).toEqual([409, { error: 'stale_device_list' }]);
    const ghost = await api.put('/v1/device-list', signedListWire(alice, 3, [1, 2, 3]), a.token);
    expect([ghost.status, ghost.body]).toEqual([422, { error: 'unknown_device' }]);
    expect((await api.get('/v1/devices', undefined, a.token)).body.deviceListVersion).toBe(2);
    // Bob's list names device 2 as well: ids repeat across accounts and stay separate.
    await bobUnchanged('Alice published a list');

    // ---- Prekeys for device 2 --------------------------------------------------------------------------
    const phoneKeys = await api.put(
      '/v1/keys',
      { signedPreKey: signedPreKeyWire(alice, 2), oneTimePreKeys: oneTimePreKeysWire(1, 10) },
      phoneToken,
    );
    expect(phoneKeys.body).toEqual({ oneTimePreKeys: 10 });
    expect((await api.get('/v1/keys/count', undefined, a.token)).body).toEqual({ oneTimePreKeys: 20 });
    const dup = await api.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(5, 1) }, phoneToken);
    expect([dup.status, dup.body]).toEqual([409, { error: 'duplicate_prekey' }]);
    expect((await api.get('/v1/keys/count', undefined, phoneToken)).body).toEqual({ oneTimePreKeys: 10 });
    await bobUnchanged('Alice uploaded prekeys');

    // ---- Backup updates, from the phone and from the first device -------------------------------------
    const first = randomBytes(64);
    const second = randomBytes(64);
    const up1 = await api.put('/v1/backup', { backup: backupWire(alice, first), baseVersion: 1 }, phoneToken);
    expect([up1.status, up1.body]).toEqual([200, { version: 2 }]);
    const up2 = await api.put('/v1/backup', { backup: backupWire(alice, second), baseVersion: 2 }, a.token);
    expect([up2.status, up2.body]).toEqual([200, { version: 3 }]);
    const stale = await api.put('/v1/backup', { backup: backupWire(alice, first), baseVersion: 2 }, a.token);
    expect([stale.status, stale.body]).toEqual([409, { error: 'version_conflict' }]);
    const stored = (await api.get('/v1/backup', undefined, phoneToken)).body;
    expect(stored.version).toBe(3);
    expect(decryptBackup(alice.backupKey, fromBase64Url(stored.backup))).toEqual(second);
    await bobUnchanged('Alice updated her backup');

    // ---- The phone is removed: the device row, then a new list -------------------------------------------
    expect((await api.del('/v1/devices/2', undefined, a.token)).status).toBe(204);
    const gone = await api.get('/v1/devices', undefined, phoneToken);
    expect([gone.status, gone.body]).toEqual([401, INVALID]);
    expect(await prekeyCount(alice, 2)).toBe(0);
    expect(await prekeyCount(alice, 1)).toBe(20);
    // Deleting the device does not touch the signed list: it still names device 2 until Alice re-signs.
    const afterDelete = (await api.get('/v1/devices', undefined, a.token)).body;
    expect(idsOf(afterDelete.devices)).toEqual([1]);
    expect(afterDelete.deviceList).toMatchObject({ version: 2, deviceIds: [1, 2] });
    expect((await api.del('/v1/devices/2', undefined, a.token)).status).toBe(204);
    const unlinked = await api.put('/v1/device-list', signedListWire(alice, 3, [1]), a.token);
    expect([unlinked.status, unlinked.body]).toEqual([200, { version: 3 }]);
    expect((await api.get('/v1/devices', undefined, a.token)).body.deviceList).toMatchObject({
      version: 3,
      deviceIds: [1],
    });
    // Bob's device 2, with its token and its seven prekeys, is still there.
    await bobUnchanged('Alice removed her phone');

    // ---- Alice changes her password -----------------------------------------------------------------------
    const wrongCurrent = await api.put(
      '/v1/password',
      { currentAuthKey: b(randomBytes(32)), newSalt: b(newAlice.salt), newAuthKey: b(newAlice.authKey) },
      a.token,
    );
    expect([wrongCurrent.status, wrongCurrent.body]).toEqual([401, INVALID]);
    const changed = await api.put(
      '/v1/password',
      { currentAuthKey: b(alice.authKey), newSalt: b(newAlice.salt), newAuthKey: b(newAlice.authKey) },
      a.token,
    );
    expect(changed.status).toBe(204);
    expect(changed.body).toBeUndefined();
    next();
    const oldPassword = await login(app, alice, a.totpSecret, clock);
    expect([oldPassword.status, oldPassword.body]).toEqual([401, INVALID]);
    expect((await api.post('/v1/auth/salt', { username: alice.username })).body).toEqual({ salt: b(newAlice.salt) });
    next();
    const relogin = await login(app, newAlice, a.totpSecret, clock);
    expect(relogin.status).toBe(200);
    expect(relogin.body.deviceId).toBe(3);
    const token3: string = relogin.body.token;
    // The first device was not signed out by the change.
    expect(idsOf((await api.get('/v1/devices', undefined, a.token)).body.devices)).toEqual([1, 3]);
    await bobUnchanged('Alice changed her password');

    // ---- She regenerates the recovery code, then recovers with the new one ---------------------------------
    const newCode = generateRecoveryCode();
    const { recoveryAuthKey: newRecoveryAuthKey, backupKey: newBackupKey } = deriveRecoveryKeys(newCode);
    expect(newCode).not.toBe(alice.recoveryCode);
    const rotatedBackup = b(encryptBackup(newBackupKey, second));
    const regenBody = {
      currentAuthKey: b(newAlice.authKey),
      newRecoveryAuthKey: b(newRecoveryAuthKey),
      backup: rotatedBackup,
      baseVersion: 3,
    };
    const wrongPassword = await api.put('/v1/recovery', { ...regenBody, currentAuthKey: b(alice.authKey) }, token3);
    expect([wrongPassword.status, wrongPassword.body]).toEqual([401, INVALID]);
    const outdated = await api.put('/v1/recovery', { ...regenBody, baseVersion: 2 }, token3);
    expect([outdated.status, outdated.body]).toEqual([409, { error: 'version_conflict' }]);
    const regen = await api.put('/v1/recovery', regenBody, token3);
    expect([regen.status, regen.body]).toEqual([200, { version: 4 }]);

    // The old code is dead.
    const oldCode = await api.post('/v1/recovery/start', {
      username: alice.username,
      recoveryAuthKey: b(alice.recoveryAuthKey),
    });
    expect([oldCode.status, oldCode.body]).toEqual([401, INVALID]);

    const recoveryFixture: Fixture = { ...newAlice, recoveryCode: newCode, recoveryAuthKey: newRecoveryAuthKey, backupKey: newBackupKey };
    next();
    const recovered = await recoverAccount(app, clock, recoveryFixture, resetCreds);
    expect(decryptBackup(newBackupKey, fromBase64Url(recovered.started.backup))).toEqual(second);
    expect(recovered.started).toMatchObject({ backupVersion: 4, deviceListVersion: 3 });
    // Devices 1 to 3 were used; the new one is 4, in a list at version 4 that names only it.
    expect(recovered.deviceId).toBe(4);
    const afterReset = (await api.get('/v1/devices', undefined, recovered.token)).body;
    expect(idsOf(afterReset.devices)).toEqual([4]);
    expect(afterReset.deviceList).toMatchObject({ version: 4, deviceIds: [4] });
    expect((await api.get('/v1/backup', undefined, recovered.token)).body).toMatchObject({ version: 5 });
    expect((await api.get('/v1/keys/count', undefined, recovered.token)).body).toEqual({ oneTimePreKeys: 5 });
    for (const token of [a.token, token3, phoneToken]) {
      const dead = await api.get('/v1/devices', undefined, token);
      expect([dead.status, dead.body]).toEqual([401, INVALID]);
    }
    expect(await prekeyCount(alice, 1)).toBe(0);

    // Neither the old password nor the old authenticator works; the new pair does.
    const reset: Fixture = { ...newAlice, ...resetCreds };
    next();
    for (const [f, secret] of [[newAlice, a.totpSecret], [alice, a.totpSecret], [reset, a.totpSecret]] as const) {
      const res = await login(app, f, secret, clock);
      expect([res.status, res.body]).toEqual([401, INVALID]);
    }
    const fresh = await login(app, reset, recovered.totpSecret, clock);
    expect(fresh.status).toBe(200);
    expect(fresh.body.deviceId).toBe(5);
    await bobUnchanged('Alice recovered');

    // ---- Alice deletes her account -------------------------------------------------------------------------
    next();
    const wrongCodeDelete = await api.del(
      '/v1/account',
      { authKey: b(resetCreds.authKey), code: wrongCode(recovered.totpSecret, clock.now()) },
      recovered.token,
    );
    expect([wrongCodeDelete.status, wrongCodeDelete.body]).toEqual([401, INVALID]);
    expect(await accountId(alice)).toBeDefined();
    const deleted = await api.del(
      '/v1/account',
      { authKey: b(resetCreds.authKey), code: totpCode(recovered.totpSecret, clock.now()) },
      recovered.token,
    );
    expect(deleted.status).toBe(204);

    expect(await accountId(alice)).toBeUndefined();
    // Nothing of Alice's is left: only Bob's two devices and his 27 prekeys remain.
    expect((await rows('SELECT count(*)::int AS n FROM devices', []))[0].n).toBe(2);
    expect((await rows('SELECT count(*)::int AS n FROM one_time_prekeys', []))[0].n).toBe(27);
    expect((await rows('SELECT count(*)::int AS n FROM retired_usernames', []))[0].n).toBe(1);
    for (const token of [recovered.token, fresh.body.token as string]) {
      const dead = await api.get('/v1/devices', undefined, token);
      expect([dead.status, dead.body]).toEqual([401, INVALID]);
    }
    next();
    const afterDeletion = await login(app, reset, recovered.totpSecret, clock);
    expect([afterDeletion.status, afterDeletion.body]).toEqual([401, INVALID]);
    // The salt route still answers (with a fake salt); the name cannot be taken again.
    const fake = await api.post('/v1/auth/salt', { username: alice.username });
    expect(fake.status).toBe(200);
    expect(fake.body.salt).toHaveLength(22);
    expect(fake.body.salt).not.toBe(b(resetCreds.salt));
    const again = await beginSignup(app, clock, alice);
    expect([again.status, again.body]).toEqual([409, { error: 'username_unavailable' }]);
    await bobUnchanged('Alice deleted her account');

    // Bob is fully functional afterwards.
    next();
    const bobAgain = await login(app, bob, bo.totpSecret, clock);
    expect(bobAgain.status).toBe(200);
    expect(bobAgain.body.deviceId).toBe(3);
    expect((await api.get('/v1/backup', undefined, bo.token)).status).toBe(200);

    // ---- No 5xx anywhere, including requests made by the helpers --------------------------------------------
    expect(calls).toBeGreaterThan(60);
    const requests = lines.map((l) => JSON.parse(l) as { msg: string; status: number }).filter((l) => l.msg === 'request');
    expect(requests.length).toBeGreaterThan(calls);
    expect(requests.filter((r) => r.status >= 500)).toEqual([]);
  });
});
