import {
  signDeviceList,
  derivePasswordAuthKey,
  deriveRecoveryKeys,
  fromBase64Url,
  generateOneTimePreKeys,
  identityFromPrivateKey,
  normalizeRecoveryCode,
  toBase64Url,
  utf8,
  verifyDeviceList,
} from '@orbit/crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { completeSetup } from '../src/account';
import { createClientInternals } from '../src/client';
import { OrbitError } from '../src/errors';
import { storedIdentity } from '../src/prekeys';
import { keys, loadAccount, newContact, put, type AccountRecord } from '../src/state';
import type { TransportResponse } from '../src/types';
import { totpCode } from './helpers/totp';
import { createWorld, type TestClient, type World } from './helpers/world';

let world: World;

beforeAll(async () => {
  world = await createWorld();
});

afterAll(async () => {
  await world.close();
});

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OrbitError);
  expect((err as OrbitError).code).toBe(code);
  expect((err as OrbitError).message).toBe(code);
}

async function account(c: TestClient): Promise<AccountRecord> {
  const a = await loadAccount(c.store);
  if (a === undefined) throw new Error('no account');
  return a;
}

/** The server's device rows and list, the list verified with the account's identity. */
async function serverDevices(c: TestClient): Promise<{ rows: number[]; version: number; ids: number[] | null }> {
  const a = await account(c);
  const res = await c.core.api.devices();
  const identityKey = identityFromPrivateKey(fromBase64Url(a.identityPrivateKey)).signing.publicKey;
  const ids =
    res.deviceList === null
      ? null
      : verifyDeviceList(
          identityKey,
          {
            list: { username: res.deviceList.username, version: res.deviceList.version, deviceIds: res.deviceList.deviceIds },
            signature: fromBase64Url(res.deviceList.signature),
          },
          0,
        ).deviceIds;
  return { rows: res.devices.map((d) => d.id), version: res.deviceListVersion, ids };
}

/** A six-digit code the server rejects now: none of the steps it accepts (t-1, t, t+1) produces it. */
function wrongCode(secret: string): string {
  const now = world.serverClock.now();
  const valid = new Set([-30_000, 0, 30_000].map((d) => totpCode(secret, now + d)));
  for (let n = 0; ; n++) {
    const c = String(n).padStart(6, '0');
    if (!valid.has(c)) return c;
  }
}

function snapshotContains(snapshot: Record<string, string>, needle: string): boolean {
  return Object.entries(snapshot).some(([k, v]) => k.includes(needle) || v.includes(needle));
}

describe('sign-up', () => {
  it('sign-up end to end', async () => {
    const c = world.newClient('alice');
    await c.client.init();
    expect(await c.client.account.status()).toEqual({ state: 'signed_out' });
    await world.signUp(c);
    expect(await c.client.account.status()).toEqual({ state: 'signed_in', username: c.username, deviceId: 1 });
    const d = await serverDevices(c);
    expect(d).toEqual({ rows: [1], version: 1, ids: [1] });
    expect(await c.core.api.keyCount()).toBe(100);
    const a = await account(c);
    expect(a).toMatchObject({ username: c.username, deviceId: 1, setup: 'complete', nextSignedPreKeyId: 2, nextOneTimePreKeyId: 101, leftoverDeviceId: null, backupVersion: 1 });
    expect(await c.store.list(keys.signedPreKeyPrefix)).toHaveLength(1);
    expect(await c.store.list(keys.oneTimePreKeyPrefix)).toHaveLength(100);
    expect(await c.store.get(keys.pendingSignup)).toBeUndefined();
  });

  it('password and recovery code are never stored (the derived backup key is, by design)', async () => {
    const c = world.newClient();
    const { recoveryCode, totp } = await c.client.account.signUpBegin({ username: c.username, password: c.password });
    let snap = await c.store.snapshot();
    const pending = JSON.parse(snap[keys.pendingSignup]!) as { salt: string };
    const { recoveryAuthKey } = deriveRecoveryKeys(recoveryCode);
    const authKey = derivePasswordAuthKey(c.password, fromBase64Url(pending.salt));
    const secrets = [
      c.password,
      toBase64Url(utf8(c.password)),
      recoveryCode,
      normalizeRecoveryCode(recoveryCode),
      totp.secret,
      toBase64Url(authKey),
      toBase64Url(recoveryAuthKey),
    ];
    expect(Object.keys(snap)).toEqual([keys.pendingSignup]);
    for (const s of secrets) expect(snapshotContains(snap, s)).toBe(false);
    await c.client.account.signUpConfirm({ password: c.password, code: world.nextTotp(totp.secret) });
    snap = await c.store.snapshot();
    for (const s of secrets) expect(snapshotContains(snap, s)).toBe(false);
  });

  it('signUpBegin is invalid_state while an awaiting identity record exists', async () => {
    const base = world.newClient();
    await world.signUp(base);
    const c = world.newClient();
    c.username = base.username;
    c.password = base.password;
    await c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(base.totpSecret!) });
    expect((await c.client.account.status()).state).toBe('awaiting_identity');
    const before = await c.store.snapshot();
    await expect(c.client.account.signUpBegin({ username: 'other_name_1', password: c.password })).rejects.toMatchObject({ code: 'invalid_state' });
    expect(await c.store.snapshot()).toEqual(before);
  });

  it('begin, reload, confirm', async () => {
    const c = world.newClient();
    const { totp } = await c.client.account.signUpBegin({ username: c.username, password: c.password });
    expect(await c.client.account.status()).toEqual({ state: 'pending_signup' });
    // A new client over the same store, as after an app restart.
    const { client } = createClientInternals({ store: c.store, transport: world.makeTransport(), clock: c.clock });
    await client.init();
    expect(await client.account.status()).toEqual({ state: 'pending_signup' });
    await client.account.signUpConfirm({ password: c.password, code: world.nextTotp(totp.secret) });
    expect(await client.account.status()).toEqual({ state: 'signed_in', username: c.username, deviceId: 1 });
  });

  it('wrong code leaves the pending sign-up; a retry succeeds', async () => {
    const c = world.newClient();
    const { totp } = await c.client.account.signUpBegin({ username: c.username, password: c.password });
    const pending = await c.store.get(keys.pendingSignup);
    await rejectsWith(c.client.account.signUpConfirm({ password: c.password, code: wrongCode(totp.secret) }), 'invalid_credentials');
    expect(await c.store.get(keys.pendingSignup)).toBe(pending);
    expect(await c.store.get(keys.account)).toBeUndefined();
    await c.client.account.signUpConfirm({ password: c.password, code: world.nextTotp(totp.secret) });
    expect((await c.client.account.status()).state).toBe('signed_in');
  });

  it('confirm without a pending sign-up is invalid_state', async () => {
    const c = world.newClient();
    await rejectsWith(c.client.account.signUpConfirm({ password: c.password, code: '123456' }), 'invalid_state');
    expect(c.transport.log).toHaveLength(0);
  });

  it('invalid username and empty password are invalid_request before any request', async () => {
    const c = world.newClient();
    for (const username of ['ab', 'has space', 'x'.repeat(33), 'é_unicode', '']) {
      await rejectsWith(c.client.account.signUpBegin({ username, password: c.password }), 'invalid_request');
    }
    await rejectsWith(c.client.account.signUpBegin({ username: c.username, password: '' }), 'invalid_request');
    expect(c.transport.log).toHaveLength(0);
    expect(await c.store.snapshot()).toEqual({});
  });

  it('a lost confirm reply is recovered by login', async () => {
    const c = world.newClient();
    const { totp } = await c.client.account.signUpBegin({ username: c.username, password: c.password });
    c.transport.onRequest((r) => r.path === '/v1/accounts/confirm', 'fail-after');
    await rejectsWith(c.client.account.signUpConfirm({ password: c.password, code: world.nextTotp(totp.secret) }), 'network');
    const lost = c.transport.log.find((e) => e.path === '/v1/accounts/confirm')!.response as { token: string; deviceId: number };
    expect(lost.deviceId).toBe(1);
    expect((await c.client.account.status()).state).toBe('pending_signup');
    // The retry cannot work: the account is already active.
    await rejectsWith(c.client.account.signUpConfirm({ password: c.password, code: world.nextTotp(totp.secret) }), 'invalid_credentials');

    await c.client.account.login({ username: c.username.toUpperCase(), password: c.password, code: world.nextTotp(totp.secret) });
    expect(await c.client.account.status()).toEqual({ state: 'signed_in', username: c.username, deviceId: 2 });
    expect(await c.store.get(keys.pendingSignup)).toBeUndefined();
    expect(await account(c)).toMatchObject({ setup: 'complete', leftoverDeviceId: null, backupVersion: 1 });
    expect(await serverDevices(c)).toEqual({ rows: [2], version: 2, ids: [2] });
    expect(await c.core.api.keyCount()).toBe(100);
    const res = await world.makeTransport().request({ method: 'GET', path: '/v1/devices', token: lost.token });
    expect(res.status).toBe(401);
  });

  it('a pending identity that does not sign the server list fails login and changes nothing', async () => {
    const owner = world.newClient();
    await world.signUp(owner);
    // A store whose pending sign-up names the owner's account but holds another identity.
    const c = world.newClient();
    await c.client.account.signUpBegin({ username: c.username, password: c.password });
    const pending = JSON.parse((await c.store.get(keys.pendingSignup))!) as Record<string, unknown>;
    await c.store.batch([put(keys.pendingSignup, { ...pending, username: owner.username })]);
    const before = await c.store.snapshot();
    await rejectsWith(
      c.client.account.login({ username: owner.username, password: owner.password, code: world.nextTotp(owner.totpSecret!) }),
      'bad_response',
    );
    expect(await c.store.snapshot()).toEqual(before);
    // The device the login created was removed again; the owner's list is untouched.
    expect(await serverDevices(owner)).toEqual({ rows: [1], version: 1, ids: [1] });
  });

  it('a pending sign-up for another username gives identity_required', async () => {
    const c = world.newClient();
    await c.client.account.signUpBegin({ username: c.username, password: c.password });
    const n = c.transport.log.length;
    await rejectsWith(c.client.account.login({ username: 'someone_else', password: c.password, code: '123456' }), 'identity_required');
    expect(c.transport.log.length).toBe(n);
  });

  it('username taken', async () => {
    const a = world.newClient();
    await world.signUp(a);
    const b = world.newClient();
    await rejectsWith(
      b.client.account.signUpBegin({ username: a.username.toUpperCase(), password: b.password }),
      'username_unavailable',
    );
    expect(await b.store.snapshot()).toEqual({});
  });
});

describe('login and logout', () => {
  let base: TestClient;

  beforeAll(async () => {
    base = world.newClient('base');
    await world.signUp(base);
  });

  it('second device login', async () => {
    const c2 = await world.addDevice(base);
    expect(await c2.client.account.status()).toEqual({ state: 'signed_in', username: base.username, deviceId: 2 });
    const d = await serverDevices(base);
    expect(d.version).toBe(2);
    expect(d.ids).toEqual([1, 2]);
    expect(await c2.core.api.keyCount()).toBe(100);
    const a = await account(c2);
    expect(a.setup).toBe('complete');
    expect(a.identityPrivateKey).toBe((await account(base)).identityPrivateKey);
    expect(await c2.store.list(keys.oneTimePreKeyPrefix)).toHaveLength(100);
  });

  it('login with another account\'s identity in the store is identity_required', async () => {
    const other = world.newClient();
    const a = await account(base);
    await other.store.batch([put(keys.account, { ...a, username: 'someone_else', token: null, deviceId: null })]);
    await rejectsWith(
      other.client.account.login({ username: base.username, password: base.password, code: '123456' }),
      'identity_required',
    );
    expect(other.transport.log).toHaveLength(0);
  });

  it('login while signed in is invalid_state', async () => {
    await rejectsWith(
      base.client.account.login({ username: base.username, password: base.password, code: '123456' }),
      'invalid_state',
    );
    expect(base.transport.log.filter((e) => e.path === '/v1/login')).toHaveLength(0);
  });

  it('login wrong code / wrong password leaves the store unchanged', async () => {
    const c = world.newClient();
    const a = await account(base);
    await c.store.batch([put(keys.account, { ...a, token: null, deviceId: null })]);
    const before = await c.store.snapshot();
    await rejectsWith(
      c.client.account.login({ username: base.username, password: base.password, code: wrongCode(base.totpSecret!) }),
      'invalid_credentials',
    );
    expect(await c.store.snapshot()).toEqual(before);
    await rejectsWith(
      c.client.account.login({ username: base.username, password: 'wrong', code: world.nextTotp(base.totpSecret!) }),
      'invalid_credentials',
    );
    expect(await c.store.snapshot()).toEqual(before);
  });

  it('login resumes after a failed list publish', async () => {
    const owner = world.newClient();
    await world.signUp(owner);
    const c = world.newClient();
    await c.store.batch([put(keys.account, { ...(await account(owner)), token: null, deviceId: null })]);
    c.transport.onRequest((r) => r.method === 'PUT' && r.path === '/v1/device-list', 'fail-before');
    await rejectsWith(
      c.client.account.login({ username: owner.username, password: owner.password, code: world.nextTotp(owner.totpSecret!) }),
      'network',
    );
    const a = await account(c);
    expect(a.setup).toBe('list');
    expect(typeof a.token).toBe('string');
    expect(a.deviceId).toBe(2);
    expect(await c.core.api.keyCount()).toBe(100); // the keys step finished
    await completeSetup(c.core);
    expect((await account(c)).setup).toBe('complete');
    expect(await serverDevices(owner)).toMatchObject({ version: 2, ids: [1, 2] });
    // Idempotent: nothing left to do.
    const n = c.transport.log.length;
    await completeSetup(c.core);
    expect(c.transport.log.length).toBe(n);
  });

  it('login resumes after a lost keys upload', async () => {
    const owner = world.newClient();
    await world.signUp(owner);
    const c = world.newClient();
    await c.store.batch([put(keys.account, { ...(await account(owner)), token: null, deviceId: null })]);
    // The upload reaches the server but the reply is lost: the retry meets duplicate_prekey.
    c.transport.onRequest((r) => r.method === 'PUT' && r.path === '/v1/keys', 'fail-after');
    await rejectsWith(
      c.client.account.login({ username: owner.username, password: owner.password, code: world.nextTotp(owner.totpSecret!) }),
      'network',
    );
    expect((await account(c)).setup).toBe('keys');
    await completeSetup(c.core);
    expect((await account(c)).setup).toBe('complete');
    expect(await c.core.api.keyCount()).toBe(100);
    expect(await serverDevices(owner)).toMatchObject({ version: 2, ids: [1, 2] });
  });

  it('a duplicate on one upload chunk does not skip the later chunks', async () => {
    const owner = world.newClient();
    await world.signUp(owner);
    const c = world.newClient();
    await c.store.batch([put(keys.account, { ...(await account(owner)), token: null, deviceId: null })]);
    c.transport.onRequest((r) => r.method === 'PUT' && r.path === '/v1/keys', 'fail-after');
    await rejectsWith(
      c.client.account.login({ username: owner.username, password: owner.password, code: world.nextTotp(owner.totpSecret!) }),
      'network',
    );
    // 50 more stored keys make a second chunk; the first chunk is now a duplicate on the server.
    const extra = generateOneTimePreKeys(1000, 50).map((k) => ({
      id: k.id,
      privateKey: toBase64Url(k.keyPair.privateKey),
      publicKey: toBase64Url(k.keyPair.publicKey),
    }));
    await c.store.batch(extra.map((k) => put(keys.oneTimePreKey(k.id), k)));
    await completeSetup(c.core);
    expect(await c.core.api.keyCount()).toBe(150);
    expect((await account(c)).setup).toBe('complete');
  });

  it('logout', async () => {
    const owner = world.newClient();
    await world.signUp(owner);
    const c2 = await world.addDevice(owner);
    const token = (await account(c2)).token!;
    await c2.store.batch([put(keys.session('bob', 1), { fake: true }), put(keys.held('bob', 0), { envelope: 'e', at: 1 })]);
    expect(await c2.client.account.logout()).toEqual({ server: true });
    expect(await serverDevices(owner)).toEqual({ rows: [1], version: 3, ids: [1] });
    const res = await world.makeTransport().request({ method: 'GET', path: '/v1/devices', token });
    expect(res.status).toBe(401);
    const a = await account(c2);
    expect(a).toMatchObject({ token: null, deviceId: null, leftoverDeviceId: null, username: owner.username });
    expect(a.identityPrivateKey).toBe((await account(owner)).identityPrivateKey);
    expect(await c2.store.list('session/')).toEqual([]);
    expect(await c2.store.list('held/')).toEqual([]);
    expect(await c2.store.list('prekey/')).toEqual([]);
    expect(await c2.client.account.status()).toEqual({ state: 'signed_out', username: owner.username });
  });

  it('logout of the only device keeps the list and deletes the device', async () => {
    const c = world.newClient();
    await world.signUp(c);
    const token = (await account(c)).token!;
    await c.client.account.logout();
    expect(c.transport.log.some((e) => e.method === 'PUT')).toBe(false);
    const res = await world.makeTransport().request({ method: 'GET', path: '/v1/devices', token });
    expect(res.status).toBe(401);
    expect((await c.client.account.status()).state).toBe('signed_out');
  });

  it('logout keeps contacts and messages and clears stored envelopes of queued messages', async () => {
    const c = world.newClient();
    await world.signUp(c);
    const contact = { ...newContact('bob'), identityKey: 'k', heldCount: 2, nextHeld: 2 };
    const message = { v: 1, id: 'm1' };
    const outbox = {
      v: 1,
      id: 'm1',
      at: 5,
      to: 'bob',
      legs: [{ target: 'bob', version: 1, envelopes: [{ deviceId: 1, envelope: 'x' }], done: false }],
      attempts: 0,
      nextAttemptAt: 0,
      reason: null,
      staleStreak: 0,
    };
    await c.store.batch([
      put(keys.contact('bob'), contact),
      put(keys.held('bob', 0), { envelope: 'e0', at: 1 }),
      put(keys.held('bob', 1), { envelope: 'e1', at: 2 }),
      put(keys.message('bob', 5, 'm1'), message),
      put(keys.outbox(5, 'm1'), outbox),
    ]);
    await c.client.account.logout();
    // Held envelopes are gone, so the contact's count follows; everything else about it stays.
    expect(JSON.parse((await c.store.get(keys.contact('bob')))!)).toEqual({ ...contact, heldCount: 0 });
    expect(await c.store.list(keys.heldPrefix('bob'))).toEqual([]);
    expect(JSON.parse((await c.store.get(keys.message('bob', 5, 'm1')))!)).toEqual(message);
    const ob = JSON.parse((await c.store.get(keys.outbox(5, 'm1')))!);
    expect(ob.legs[0].envelopes).toEqual([]);
    expect(ob.legs[0].target).toBe('bob');
  });

  it('logout offline records the leftover device; the next login removes it', async () => {
    const owner = world.newClient();
    await world.signUp(owner);
    const c2 = await world.addDevice(owner);
    c2.transport.onRequest((r) => r.method === 'DELETE' || r.method === 'PUT', 'fail-before', 10);
    expect(await c2.client.account.logout()).toEqual({ server: false });
    const a = await account(c2);
    expect(a).toMatchObject({ token: null, deviceId: null, leftoverDeviceId: 2 });
    expect(await c2.store.list('prekey/')).toEqual([]);
    expect(await serverDevices(owner)).toEqual({ rows: [1, 2], version: 2, ids: [1, 2] });

    // Back online: log in again as a new device.
    const c2b = world.newClient();
    const { client } = createClientInternals({ store: c2.store, transport: c2b.transport, clock: c2.clock });
    await client.account.login({ username: owner.username, password: owner.password, code: world.nextTotp(owner.totpSecret!) });
    expect(await client.account.status()).toEqual({ state: 'signed_in', username: owner.username, deviceId: 3 });
    const published = c2b.transport.log.filter((e) => e.method === 'PUT' && e.path === '/v1/device-list');
    expect(published).toHaveLength(1);
    expect((published[0]!.body as { deviceIds: number[] }).deviceIds).toEqual([1, 3]);
    expect(await serverDevices(owner)).toEqual({ rows: [1, 3], version: 3, ids: [1, 3] });
    expect((await account(c2)).leftoverDeviceId).toBeNull();
  });

  it('logout with every request failing reports server: false and still signs out locally', async () => {
    const c = world.newClient();
    await world.signUp(c);
    c.transport.onRequest(() => true, 'fail-before', 50);
    expect(await c.client.account.logout()).toEqual({ server: false });
    expect(await account(c)).toMatchObject({ token: null, deviceId: null, leftoverDeviceId: 1 });
    expect(await c.client.account.status()).toEqual({ state: 'signed_out', username: c.username });
  });

  it('logout({wipe: true}) with every request failing reports server: false and empties the store', async () => {
    const c = world.newClient();
    await world.signUp(c);
    c.transport.onRequest(() => true, 'fail-before', 50);
    expect(await c.client.account.logout({ wipe: true })).toEqual({ server: false });
    expect(await c.store.snapshot()).toEqual({});
  });

  it('logout when the token is already revoked (401) reports server: true', async () => {
    const owner = world.newClient();
    await world.signUp(owner);
    const c2 = await world.addDevice(owner);
    await owner.client.devices.remove((await account(c2)).deviceId!);
    expect(await c2.client.account.logout()).toEqual({ server: true });
  });

  it('logout({wipe: true}) removes everything', async () => {
    const c = world.newClient();
    await world.signUp(c);
    await c.client.account.logout({ wipe: true });
    expect(await c.store.snapshot()).toEqual({});
    expect(await c.client.account.status()).toEqual({ state: 'signed_out' });
  });
});

describe('own-list high-water mark', () => {
  async function signedUp(): Promise<TestClient> {
    const c = world.newClient('hw');
    await world.signUp(c);
    return c;
  }
  const isDevices = (r: { method: string; path: string }): boolean => r.method === 'GET' && r.path === '/v1/devices';

  async function setMark(c: TestClient, ownListVersion: number): Promise<void> {
    await c.store.batch([put(keys.account, { ...(await account(c)), ownListVersion })]);
  }

  const noList = (res: TransportResponse): TransportResponse => ({
    ...res,
    body: { devices: (res.body as { devices: unknown[] }).devices, deviceList: null, deviceListVersion: 0 },
  });

  it('rejects a list below the mark, and an absent list', async () => {
    const c = await signedUp();
    await setMark(c, 5);
    const before = await c.store.snapshot();
    await rejectsWith(c.client.devices.list(), 'bad_response');
    c.transport.onRequest(isDevices, noList);
    await rejectsWith(c.client.devices.list(), 'bad_response');
    expect(await c.store.snapshot()).toEqual(before);
  });

  it('accepts a list at a higher version and stores it', async () => {
    const c = await signedUp();
    await setMark(c, 0);
    const id = storedIdentity((await account(c)).identityPrivateKey);
    c.transport.onRequest(isDevices, (res) => {
      const body = res.body as { devices: unknown[]; deviceList: { username: string; deviceIds: number[] } };
      const l = body.deviceList;
      const signed = signDeviceList(id, { username: l.username, version: 6, deviceIds: l.deviceIds });
      return { ...res, body: { ...body, deviceListVersion: 6, deviceList: { ...l, version: 6, signature: toBase64Url(signed.signature) } } };
    });
    expect((await c.client.devices.list()).list!.version).toBe(6);
    expect((await account(c)).ownListVersion).toBe(6);
  });

  it('trusts the first list once and stores it', async () => {
    const c = await signedUp();
    expect((await account(c)).ownListVersion).toBeUndefined();
    expect((await c.client.devices.list()).list!.version).toBe(1);
    expect((await account(c)).ownListVersion).toBe(1);
  });

  it('a publish moves the mark to the published version', async () => {
    const c = await signedUp();
    await c.client.devices.publishList([1]);
    expect((await account(c)).ownListVersion).toBe(2);
  });
});

describe('awaiting identity', () => {
  it('a store with only an awaiting record reports awaiting_identity and its token is used', async () => {
    const c = world.newClient('aw');
    await c.store.batch([put(keys.awaitingIdentity, { v: 1, username: 'alice', deviceId: 4, token: 'tok-awaiting' })]);
    expect(await c.client.account.status()).toEqual({ state: 'awaiting_identity', username: 'alice', deviceId: 4 });
    const tokens: (string | undefined)[] = [];
    const inner = c.transport.request.bind(c.transport);
    c.transport.request = async (req) => {
      tokens.push(req.token);
      return inner(req);
    };
    await c.core.api.keyCount().catch(() => undefined);
    expect(tokens).toEqual(['tok-awaiting']);
  });
});

describe('login without the identity', () => {
  let base: TestClient;

  beforeAll(async () => {
    base = world.newClient('lw');
    await world.signUp(base);
  });

  async function awaitingDevice(): Promise<TestClient> {
    const c = world.newClient();
    c.username = base.username;
    c.password = base.password;
    await c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(base.totpSecret!) });
    return c;
  }

  it('login on an empty store awaits the identity, stores only the awaiting record, and logout removes the device', async () => {
    const before = await serverDevices(base);
    const c = await awaitingDevice();
    expect(await c.client.account.status()).toEqual({ state: 'awaiting_identity', username: base.username, deviceId: 2 });
    expect(Object.keys(await c.store.snapshot())).toEqual([keys.awaitingIdentity]);
    const after = await serverDevices(base);
    expect(after.rows).toHaveLength(before.rows.length + 1);
    expect(after.ids).toEqual(before.ids);
    expect(after.version).toBe(before.version);

    await rejectsWith(c.client.account.login({ username: c.username, password: c.password, code: '123456' }), 'invalid_state');
    await rejectsWith(c.client.start(), 'invalid_state');

    const events: unknown[] = [];
    c.client.on('signedOut', (e) => events.push(e));
    expect(await c.client.account.logout()).toEqual({ server: true });
    expect(await c.client.account.status()).toEqual({ state: 'signed_out' });
    expect(await c.store.snapshot()).toEqual({});
    expect((await serverDevices(base)).rows).toEqual(before.rows);
    expect(events).toEqual([]);
  });

  it('logout({wipe: true}) in the awaiting state empties the store and deletes the device', async () => {
    const before = await serverDevices(base);
    const c = await awaitingDevice();
    await c.client.account.logout({ wipe: true });
    expect(await c.store.snapshot()).toEqual({});
    expect((await serverDevices(base)).rows).toEqual(before.rows);
  });

  it('logout in the awaiting state reports server: false when the DELETE failed', async () => {
    const c = await awaitingDevice();
    c.transport.onRequest((r) => r.method === 'DELETE', 'fail-before', 10);
    expect(await c.client.account.logout()).toEqual({ server: false });
    expect(await c.store.snapshot()).toEqual({});
  });

  it('invalid username on an empty store is invalid_request before any request', async () => {
    const c = world.newClient();
    await rejectsWith(c.client.account.login({ username: 'x', password: 'pw', code: '123456' }), 'invalid_request');
    expect(c.transport.log).toHaveLength(0);
  });

  it('the sweep revokes the awaiting token: status stays awaiting until the next request, whose 401 signs out', async () => {
    const c = await awaitingDevice();
    const events: unknown[] = [];
    c.client.on('signedOut', (e) => events.push(e));
    // The server's sweep is not exported to this package: its effect (the unlisted device row is gone) is applied
    // through the world's pool.
    const removed = await world.db.pool.query(
      'DELETE FROM devices d USING accounts a WHERE a.id = d.account_id AND a.username = $1 AND d.id = $2',
      [base.username, (await c.client.account.status()).deviceId],
    );
    expect(removed.rowCount).toBe(1);
    expect((await c.client.account.status()).state).toBe('awaiting_identity');
    await c.core.api.devices().catch(() => undefined);
    await vi.waitFor(async () => expect(await c.client.account.status()).toEqual({ state: 'signed_out' }));
    expect(events).toHaveLength(1);
    expect(await c.store.snapshot()).toEqual({});
  });
});
