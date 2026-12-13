import { decryptBackup, encryptBackup, generateRecoveryCode, fromBase64Url, generateIdentityKeyPair, toBase64Url, deriveRecoveryKeys } from '@orbit/crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { uploadBackup, encodeBackup } from '../src/backup';
import { OrbitError } from '../src/errors';
import { del, keys, listJson, loadAccount, put, readJson, type ContactRecord, type OutboxRecord } from '../src/state';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
const started: TestClient[] = [];

beforeAll(async () => {
  world = await createWorld();
});

afterEach(async () => {
  for (const c of started.splice(0)) await c.client.stop();
});

afterAll(async () => {
  await world.close();
});

async function code(p: Promise<unknown>): Promise<string | undefined> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  return e instanceof OrbitError ? e.code : e === undefined ? undefined : 'not_orbit_error';
}

const peerKey = toBase64Url(generateIdentityKeyPair().signing.publicKey);

function contact(username: string, identityKey: string): ContactRecord {
  return {
    v: 1,
    username,
    identityKey,
    state: 'trusted',
    changedKey: null,
    listVersion: 0,
    deviceIds: [],
    heldCount: 0,
    nextHeld: 0,
    lastMessage: null,
    updatedAt: 5,
  };
}

/** A signed-up account that has pinned `carol_peer` and uploaded its backup. */
async function oldDevice(name: string): Promise<{ old: TestClient; recoveryCode: string }> {
  const old = world.newClient(name);
  const { recoveryCode } = await world.signUp(old);
  const a = (await loadAccount(old.store))!;
  await old.store.batch([put(keys.contact('carol_peer'), contact('carol_peer', peerKey)), put(keys.account, { ...a, backupDirty: true })]);
  expect(await old.core.queue.run(() => uploadBackup(old.core))).toBe('uploaded');
  return { old, recoveryCode };
}

/** A fresh store that signs in with the password and stays without the identity. */
async function awaiting(of: TestClient, o: { shareProfileKey?: boolean } = {}): Promise<TestClient> {
  const c = world.newClient('user', o);
  c.username = of.username;
  c.password = of.password;
  c.totpSecret = of.totpSecret;
  await c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(of.totpSecret!) });
  expect((await c.client.account.status()).state).toBe('awaiting_identity');
  return c;
}

describe('recovery R1', () => {
  it('restores the identity and contacts; the old device stays signed in and both receive', async () => {
    const { old, recoveryCode } = await oldDevice('rec');
    const fresh = await awaiting(old);
    await fresh.client.account.restore({ recoveryCode: recoveryCode.toLowerCase().replace(/-/g, ' ') });

    const a = (await loadAccount(fresh.store))!;
    expect(a).toMatchObject({ setup: 'complete', username: old.username });
    expect(a.identityPrivateKey).toBe((await loadAccount(old.store))!.identityPrivateKey);
    expect(a.backupKey).toBe(toBase64Url(deriveRecoveryKeys(recoveryCode).backupKey));
    expect(await readJson<ContactRecord>(fresh.store, keys.contact('carol_peer'))).toMatchObject({ identityKey: peerKey, state: 'trusted' });
    expect(await fresh.store.get(keys.awaitingIdentity)).toBeUndefined();

    const listing = await fresh.client.devices.list();
    expect(listing.list?.deviceIds.length).toBe(2);
    const oldId = (await old.client.account.status()).deviceId!;
    const freshId = (await fresh.client.account.status()).deviceId!;
    expect([...listing.list!.deviceIds].sort()).toEqual([oldId, freshId].sort());
    expect((await old.client.account.status()).state).toBe('signed_in');

    const peer = world.newClient('peer');
    await world.signUp(peer);
    for (const c of [old, fresh, peer]) {
      started.push(c);
      await c.client.start();
    }
    await peer.client.send(old.username, 'hello both');
    await expect.poll(async () => (await old.client.messages(peer.username)).map((m) => m.body), WAIT).toEqual(['hello both']);
    await expect.poll(async () => (await fresh.client.messages(peer.username)).map((m) => m.body), WAIT).toEqual(['hello both']);
  });

  it('is for the awaiting state only', async () => {
    const { old, recoveryCode } = await oldDevice('rst');
    expect(await code(old.client.account.restore({ recoveryCode }))).toBe('invalid_state');
    const empty = world.newClient();
    expect(await code(empty.client.account.restore({ recoveryCode }))).toBe('invalid_state');
  });

  it('a mistyped code is invalid_recovery_code, stores nothing and leaves the failure counters alone', async () => {
    const { old, recoveryCode } = await oldDevice('typo');
    const fresh = await awaiting(old);
    const before = JSON.stringify(await fresh.store.snapshot());
    expect(await code(fresh.client.account.restore({ recoveryCode: 'nonsense' }))).toBe('invalid_recovery_code');
    const bad = recoveryCode.startsWith('2') ? '3' + recoveryCode.slice(1) : '2' + recoveryCode.slice(1);
    // More attempts than the per-username failure limit (10 an hour): R1 needs no server-side code check.
    for (let i = 0; i < 12; i++) expect(await code(fresh.client.account.restore({ recoveryCode: bad }))).toBe('invalid_recovery_code');
    expect(JSON.stringify(await fresh.store.snapshot())).toBe(before);
    const again = world.newClient();
    again.username = old.username;
    await again.client.account.login({ username: old.username, password: old.password, code: world.nextTotp(old.totpSecret!) });
    expect((await again.client.account.status()).state).toBe('awaiting_identity');
    await fresh.client.account.restore({ recoveryCode });
    expect((await loadAccount(fresh.store))?.setup).toBe('complete');
  });

  it('a valid code of another account is invalid_recovery_code', async () => {
    const { old } = await oldDevice('own');
    const other = await oldDevice('oth');
    const fresh = await awaiting(old);
    expect(await code(fresh.client.account.restore({ recoveryCode: other.recoveryCode }))).toBe('invalid_recovery_code');
    expect(Object.keys(await fresh.store.snapshot())).toEqual([keys.awaitingIdentity]);
  });

  it('a backup that opens but names another identity is bad_response and stores nothing', async () => {
    const { old, recoveryCode } = await oldDevice('alien');
    const stranger = await oldDevice('strg');
    const strangerAccount = (await loadAccount(stranger.old.store))!;
    const got = await old.core.api.getBackup();
    const box = encryptBackup(
      deriveRecoveryKeys(recoveryCode).backupKey,
      encodeBackup({ v: 4, identityPrivateKey: strangerAccount.identityPrivateKey, contacts: [], ownListVersion: 1, seq: got.version + 1 }),
    );
    await old.core.api.putBackup(box, got.version);
    const fresh = await awaiting(old);
    expect(await code(fresh.client.account.restore({ recoveryCode }))).toBe('bad_response');
    expect(Object.keys(await fresh.store.snapshot())).toEqual([keys.awaitingIdentity]);
  });

  it('a list below the backup\'s own-list mark is bad_response', async () => {
    const { old, recoveryCode } = await oldDevice('mark');
    const a = (await loadAccount(old.store))!;
    const got = await old.core.api.getBackup();
    const box = encryptBackup(
      deriveRecoveryKeys(recoveryCode).backupKey,
      encodeBackup({ v: 4, identityPrivateKey: a.identityPrivateKey, contacts: [], ownListVersion: 99, seq: got.version + 1 }),
    );
    await old.core.api.putBackup(box, got.version);
    const fresh = await awaiting(old);
    expect(await code(fresh.client.account.restore({ recoveryCode }))).toBe('bad_response');
    expect(Object.keys(await fresh.store.snapshot())).toEqual([keys.awaitingIdentity]);
  });
});

describe('recovery R1 with a v3 backup', () => {
  const kTrusted = toBase64Url(generateIdentityKeyPair().signing.publicKey);
  const kBlocked = toBase64Url(generateIdentityKeyPair().signing.publicKey);
  const kStale = toBase64Url(generateIdentityKeyPair().signing.publicKey);
  const kRequest = toBase64Url(generateIdentityKeyPair().signing.publicKey);
  const contactProfileKey = toBase64Url(new Uint8Array(32).fill(7));

  /** An old device that registered its profile key and holds one contact of each kind, backed up. */
  async function rich(name: string): Promise<{ old: TestClient; recoveryCode: string }> {
    const old = world.newClient(name, { shareProfileKey: true });
    const { recoveryCode } = await world.signUp(old);
    started.push(old);
    await old.client.start();
    await expect.poll(async () => (await loadAccount(old.store))?.deliveryTokenRegistered, WAIT).toBe(true);
    await old.client.stop();
    const base = contact('x', kTrusted);
    await old.store.batch([
      put(keys.contact('trust_1'), { ...base, username: 'trust_1', profileKey: contactProfileKey, verified: true, verifiedKey: kTrusted }),
      put(keys.contact('stale_1'), { ...base, username: 'stale_1', identityKey: kStale, verified: true, verifiedKey: kTrusted }),
      put(keys.contact('block_1'), { ...base, username: 'block_1', identityKey: kBlocked, state: 'blocked' }),
      put(keys.contact('req_1'), { ...base, username: 'req_1', identityKey: kRequest, state: 'request', requestCount: 1 }),
      put(keys.account, { ...(await loadAccount(old.store))!, backupDirty: true }),
    ]);
    expect(await old.core.queue.run(() => uploadBackup(old.core))).toBe('uploaded');
    return { old, recoveryCode };
  }

  it('gives the new device the same profile key, re-registers it without sharing it again, and keeps decisions', async () => {
    const { old, recoveryCode } = await rich('v3r');
    const fresh = await awaiting(old, { shareProfileKey: true });
    await fresh.client.account.restore({ recoveryCode });

    const a = (await loadAccount(fresh.store))!;
    expect(a.profileKey).toBe((await loadAccount(old.store))!.profileKey);
    expect(a.deliveryTokenRegistered).toBe(false);
    expect(a.profileKeyShared).toBe(true);
    expect(await readJson<ContactRecord>(fresh.store, keys.contact('trust_1'))).toMatchObject({
      state: 'trusted',
      identityKey: kTrusted,
      profileKey: contactProfileKey,
      verified: true,
      verifiedKey: kTrusted,
      profileKeySent: true,
    });
    // Verification is dropped for a pin that is not the verified key; the backup's pin stays.
    const stale = (await readJson<ContactRecord>(fresh.store, keys.contact('stale_1')))!;
    expect(stale).toMatchObject({ state: 'trusted', identityKey: kStale });
    expect(stale.verified).toBeUndefined();
    expect(stale.verifiedKey).toBeUndefined();
    // Blocked: the pin only. A request was never in the backup.
    const blocked = (await readJson<ContactRecord>(fresh.store, keys.contact('block_1')))!;
    expect(blocked).toMatchObject({ state: 'blocked', identityKey: kBlocked });
    expect(blocked.profileKey).toBeUndefined();
    expect(await readJson<ContactRecord>(fresh.store, keys.contact('req_1'))).toBeUndefined();

    // start() registers the restored key's token and queues nothing for the contacts; the own devices are told the key
    // the server holds now (one sync entry), so that they all end on it.
    started.push(fresh);
    await fresh.client.start();
    await expect.poll(async () => (await loadAccount(fresh.store))?.deliveryTokenRegistered, WAIT).toBe(true);
    expect((await loadAccount(fresh.store))!.profileKey).toBe((await loadAccount(old.store))!.profileKey);
    const toOwn = (r: { method: string; path: string }): boolean => r.method === 'POST' && r.path === `/v1/messages/${fresh.username}`;
    await expect.poll(() => fresh.transport.log.some(toOwn), WAIT).toBe(true);
    expect(fresh.transport.log.filter((r) => r.method === 'POST' && r.path.startsWith('/v1/messages/') && !toOwn(r))).toEqual([]);
    expect((await listJson<OutboxRecord>(fresh.store, keys.outboxPrefix)).filter((e) => e.value.kind === 'profile_key' && e.value.to !== fresh.username)).toEqual([]);
  });

  it('a blocked contact is still blocked after R2 recovery on a fresh store', async () => {
    const { old, recoveryCode } = await rich('v3s');
    const fresh = world.newClient();
    const { totp } = await fresh.client.account.recoverBegin({ username: old.username, recoveryCode });
    await fresh.client.account.recoverFinish({ password: 'new-' + old.password, code: world.nextTotp(totp.secret) });
    expect(await readJson<ContactRecord>(fresh.store, keys.contact('block_1'))).toMatchObject({ state: 'blocked', identityKey: kBlocked });
    expect((await loadAccount(fresh.store))!.profileKey).toBe((await loadAccount(old.store))!.profileKey);
    expect((await loadAccount(fresh.store))!.deliveryTokenRegistered).toBe(false);
  });
});

describe('enableBackup and backupState', () => {
  it('turns the backup on for an account without a key; the next upload carries contacts', async () => {
    const { old, recoveryCode } = await oldDevice('en');
    const a = (await loadAccount(old.store))!;
    const { backupKey: _k, ...legacy } = a;
    await old.store.batch([put(keys.account, legacy)]);
    expect(await old.client.account.backupState()).toEqual({ state: 'off', reason: 'no_key' });

    expect(await code(old.client.account.enableBackup({ recoveryCode: 'nonsense' }))).toBe('invalid_recovery_code');
    const other = await oldDevice('en2');
    expect(await code(old.client.account.enableBackup({ recoveryCode: other.recoveryCode }))).toBe('invalid_recovery_code');
    expect(await old.client.account.backupState()).toEqual({ state: 'off', reason: 'no_key' });

    await old.client.account.enableBackup({ recoveryCode });
    expect(await old.client.account.backupState()).toEqual({ state: 'on' });
    const b = (await loadAccount(old.store))!;
    expect(b).toMatchObject({ backupKey: toBase64Url(deriveRecoveryKeys(recoveryCode).backupKey), backupDirty: true });
    await old.store.batch([put(keys.contact('dora_peer'), contact('dora_peer', peerKey))]);
    expect(await old.core.queue.run(() => uploadBackup(old.core))).toBe('uploaded');
    const got = await old.core.api.getBackup();
    const text = new TextDecoder().decode(decryptBackup(fromBase64Url(b.backupKey!), got.backup));
    expect(text).toContain('dora_peer');
    expect(text).toContain('carol_peer');
  });

  it('reports key_outdated and enableBackup clears it', async () => {
    const { old, recoveryCode } = await oldDevice('ko');
    const a = (await loadAccount(old.store))!;
    await old.store.batch([put(keys.account, { ...a, backupKeyOutdated: true })]);
    expect(await old.client.account.backupState()).toEqual({ state: 'off', reason: 'key_outdated' });
    await old.client.account.enableBackup({ recoveryCode });
    expect(await old.client.account.backupState()).toEqual({ state: 'on' });
    expect((await loadAccount(old.store))!.backupKeyOutdated).toBeUndefined();
  });

  it('needs a signed-in device', async () => {
    const empty = world.newClient();
    expect(await code(empty.client.account.enableBackup({ recoveryCode: generateRecoveryCode() }))).toBe('not_signed_in');
    expect(await code(empty.client.account.backupState())).toBe('not_signed_in');
  });
});

describe('newRecoveryCode', () => {
  it('re-keys the backup, sends the key to another device and shows nothing as a message', async () => {
    const { old: a, recoveryCode: oldCode } = await oldDevice('nc');
    const b = await world.addDevice(a);
    const { backupKey: _copied, ...withoutKey } = (await loadAccount(b.store))!;
    await b.store.batch([put(keys.account, withoutKey)]);
    for (const c of [a, b]) {
      started.push(c);
      await c.client.start();
    }
    expect(await b.client.account.backupState()).toEqual({ state: 'off', reason: 'no_key' });
    await a.store.batch([put(keys.account, { ...(await loadAccount(a.store))!, backupKeyOutdated: true })]);

    expect(await code(a.client.account.newRecoveryCode({ password: 'not-the-password' }))).toBe('invalid_credentials');
    expect((await loadAccount(a.store))!.backupKey).toBe(toBase64Url(deriveRecoveryKeys(oldCode).backupKey));

    const { recoveryCode } = await a.client.account.newRecoveryCode({ password: a.password });
    expect(recoveryCode).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(recoveryCode).not.toBe(oldCode);
    expect(await a.client.account.backupState()).toEqual({ state: 'on' });
    const newKey = toBase64Url(deriveRecoveryKeys(recoveryCode).backupKey);
    expect((await loadAccount(a.store))).toMatchObject({ backupKey: newKey, backupDirty: false });
    // The code is nowhere in the store.
    expect(JSON.stringify(await a.store.snapshot())).not.toContain(recoveryCode.replace(/-/g, ''));

    await expect.poll(() => b.client.account.backupState(), WAIT).toEqual({ state: 'on' });
    expect((await loadAccount(b.store))).toMatchObject({ backupKey: newKey, backupDirty: true });
    for (const c of [a, b]) {
      expect(await c.client.conversations()).toEqual([]);
      expect(await c.client.messages(a.username)).toEqual([]);
    }
    await expect.poll(async () => (await listJson<unknown>(a.store, keys.outboxPrefix)).length, WAIT).toBe(0);

    // A contact pinned on B reaches the backup under the new code.
    await b.store.batch([put(keys.contact('erin_peer'), contact('erin_peer', peerKey))]);
    expect(await b.core.queue.run(() => uploadBackup(b.core))).toBe('uploaded');
    const got = await b.core.api.getBackup();
    const text = new TextDecoder().decode(decryptBackup(deriveRecoveryKeys(recoveryCode).backupKey, got.backup));
    expect(text).toContain('erin_peer');
    expect(text).toContain('carol_peer');

    // R1: the old code is dead, the new one restores.
    const f1 = await awaiting(a);
    expect(await code(f1.client.account.restore({ recoveryCode: oldCode }))).toBe('invalid_recovery_code');
    await f1.client.account.restore({ recoveryCode });
    expect((await loadAccount(f1.store))!.setup).toBe('complete');
  });

  it('works for an account without a backup key, from local state', async () => {
    const { old } = await oldDevice('nk');
    const a = (await loadAccount(old.store))!;
    const { backupKey: _k, ...legacy } = a;
    await old.store.batch([put(keys.account, legacy)]);
    const { recoveryCode } = await old.client.account.newRecoveryCode({ password: old.password });
    const got = await old.core.api.getBackup();
    expect(new TextDecoder().decode(decryptBackup(deriveRecoveryKeys(recoveryCode).backupKey, got.backup))).toContain('carol_peer');
  });

  it('needs a signed-in device and a password', async () => {
    const empty = world.newClient();
    expect(await code(empty.client.account.newRecoveryCode({ password: 'x' }))).toBe('not_signed_in');
    const { old } = await oldDevice('np');
    expect(await code(old.client.account.newRecoveryCode({ password: '' }))).toBe('invalid_request');
  });
});

describe('recovery R2', () => {
  async function fresh(of: TestClient): Promise<TestClient> {
    const c = world.newClient();
    c.username = of.username;
    return c;
  }

  it('resets password and authenticator on a fresh store: old device signed out, contacts back, new password signs in', async () => {
    const { old, recoveryCode } = await oldDevice('r2');
    const events: string[] = [];
    old.client.on('signedOut', () => events.push('signedOut'));
    started.push(old);
    await old.client.start();

    const c = await fresh(old);
    const { totp } = await c.client.account.recoverBegin({ username: old.username, recoveryCode: recoveryCode.toLowerCase().replace(/-/g, ' ') });
    const newPassword = 'new-' + old.password;
    await c.client.account.recoverFinish({ password: newPassword, code: world.nextTotp(totp.secret) });

    expect((await c.client.account.status()).state).toBe('signed_in');
    const a = (await loadAccount(c.store))!;
    expect(a).toMatchObject({ setup: 'complete', username: old.username, backupKey: toBase64Url(deriveRecoveryKeys(recoveryCode).backupKey) });
    expect(a.identityPrivateKey).toBe((await loadAccount(old.store))!.identityPrivateKey);
    expect(await readJson<ContactRecord>(c.store, keys.contact('carol_peer'))).toMatchObject({ identityKey: peerKey, state: 'trusted' });
    expect((await c.client.devices.list()).list?.deviceIds).toEqual([a.deviceId]);

    // The old device's next request is a 401 and its client reports signedOut.
    await old.client.devices.list().catch(() => undefined);
    await expect.poll(() => events, WAIT).toEqual(['signedOut']);
    expect((await old.client.account.status()).state).toBe('signed_out');

    const oldLogin = world.newClient();
    expect(await code(oldLogin.client.account.login({ username: old.username, password: old.password, code: world.nextTotp(old.totpSecret!) }))).toBe('invalid_credentials');
    const next = world.newClient();
    await next.client.account.login({ username: old.username, password: newPassword, code: world.nextTotp(totp.secret) });
    expect((await next.client.account.status()).state).toBe('awaiting_identity');

    // The backup in the server carries the contacts under the new version.
    const got = await c.core.api.getBackup();
    expect(new TextDecoder().decode(decryptBackup(deriveRecoveryKeys(recoveryCode).backupKey, got.backup))).toContain('carol_peer');
  });

  it('a signed-out account of the same username recovers; local pins win; another username is identity_required', async () => {
    const { old, recoveryCode } = await oldDevice('r2s');
    const a = (await loadAccount(old.store))!;
    const other = toBase64Url(generateIdentityKeyPair().signing.publicKey);
    await old.store.batch([put(keys.contact('carol_peer'), contact('carol_peer', other))]);
    await old.client.account.logout();
    expect((await old.client.account.status()).state).toBe('signed_out');

    expect(await code(old.client.account.recoverBegin({ username: 'someone_else', recoveryCode }))).toBe('identity_required');
    const { totp } = await old.client.account.recoverBegin({ username: old.username, recoveryCode });
    await old.client.account.recoverFinish({ password: 'x-' + old.password, code: world.nextTotp(totp.secret) });
    expect((await old.client.account.status()).state).toBe('signed_in');
    expect((await loadAccount(old.store))!.identityPrivateKey).toBe(a.identityPrivateKey);
    expect(await readJson<ContactRecord>(old.store, keys.contact('carol_peer'))).toMatchObject({ identityKey: other });
  });

  it('a signed-in or awaiting store is invalid_state', async () => {
    const { old, recoveryCode } = await oldDevice('r2i');
    expect(await code(old.client.account.recoverBegin({ username: old.username, recoveryCode }))).toBe('invalid_state');
    const aw = await awaiting(old);
    expect(await code(aw.client.account.recoverBegin({ username: old.username, recoveryCode }))).toBe('invalid_state');
  });

  it('a wrong code is invalid_recovery_code; finish without begin is invalid_state', async () => {
    const { old, recoveryCode } = await oldDevice('r2w');
    const c = await fresh(old);
    const bad = recoveryCode.startsWith('2') ? '3' + recoveryCode.slice(1) : '2' + recoveryCode.slice(1);
    expect(await code(c.client.account.recoverBegin({ username: old.username, recoveryCode: bad }))).toBe('invalid_recovery_code');
    expect(await code(c.client.account.recoverBegin({ username: old.username, recoveryCode: 'nonsense' }))).toBe('invalid_recovery_code');
    expect(await code(c.client.account.recoverFinish({ password: 'pw', code: '000000' }))).toBe('invalid_state');
    expect(Object.keys(await c.store.snapshot())).toEqual([]);
  });

  it('a hostile start below the backup mark is bad_response at finish and posts nothing', async () => {
    const { old, recoveryCode } = await oldDevice('r2h');
    const a = (await loadAccount(old.store))!;
    const got = await old.core.api.getBackup();
    await old.core.api.putBackup(
      encryptBackup(deriveRecoveryKeys(recoveryCode).backupKey, encodeBackup({ v: 4, identityPrivateKey: a.identityPrivateKey, contacts: [], ownListVersion: 99, seq: got.version + 1 })),
      got.version,
    );
    const c = await fresh(old);
    const { totp } = await c.client.account.recoverBegin({ username: old.username, recoveryCode });
    let posted = 0;
    const real = c.core.api.recoveryFinish.bind(c.core.api);
    c.core.api.recoveryFinish = (r) => {
      posted++;
      return real(r);
    };
    expect(await code(c.client.account.recoverFinish({ password: 'pw-xx', code: world.nextTotp(totp.secret) }))).toBe('bad_response');
    expect(posted).toBe(0);
    expect(Object.keys(await c.store.snapshot())).toEqual([]);
  });

  it('keeps no recovery secret in the store after begin, and a second begin replaces the first', async () => {
    const { old, recoveryCode } = await oldDevice('r2m');
    const c = await fresh(old);
    const first = await c.client.account.recoverBegin({ username: old.username, recoveryCode });
    const second = await c.client.account.recoverBegin({ username: old.username, recoveryCode });
    const dump = JSON.stringify(await c.store.snapshot());
    expect(Object.keys(await c.store.snapshot())).toEqual([]);
    for (const s of [recoveryCode, recoveryCode.replace(/-/g, ''), first.totp.secret, second.totp.secret]) expect(dump).not.toContain(s);
    // The first secret no longer matches the server's pending one.
    expect(await code(c.client.account.recoverFinish({ password: 'pw-yy', code: world.nextTotp(first.totp.secret) }))).toBe('invalid_credentials');
    await c.client.account.recoverFinish({ password: 'pw-yy', code: world.nextTotp(second.totp.secret) });
    expect((await c.client.account.status()).state).toBe('signed_in');
  });

  it('a local own-list mark above the server list is bad_response at finish and posts nothing', async () => {
    const { old, recoveryCode } = await oldDevice('r2l');
    await old.client.account.logout();
    const a = (await loadAccount(old.store))!;
    await old.store.batch([put(keys.account, { ...a, ownListVersion: 99 })]);
    const { totp } = await old.client.account.recoverBegin({ username: old.username, recoveryCode });
    let posted = 0;
    const real = old.core.api.recoveryFinish.bind(old.core.api);
    old.core.api.recoveryFinish = (r) => {
      posted++;
      return real(r);
    };
    expect(await code(old.client.account.recoverFinish({ password: 'pw-zz', code: world.nextTotp(totp.secret) }))).toBe('bad_response');
    expect(posted).toBe(0);
    expect((await old.client.account.status()).state).toBe('signed_out');
  });

  it('a failure after the post ends the begun recovery; begin then finish succeeds', async () => {
    const { old, recoveryCode } = await oldDevice('r2f');
    const c = await fresh(old);
    const first = await c.client.account.recoverBegin({ username: old.username, recoveryCode });
    c.store.failBatch((ops) => ops.some((o) => o.key === keys.account));
    expect(await code(c.client.account.recoverFinish({ password: 'pw-aa', code: world.nextTotp(first.totp.secret) }))).toBe('not_orbit_error');
    expect(Object.keys(await c.store.snapshot())).toEqual([]);
    // The authenticator code is spent on the server; a retry without begin is invalid_state, not a typo.
    expect(await code(c.client.account.recoverFinish({ password: 'pw-aa', code: world.nextTotp(first.totp.secret) }))).toBe('invalid_state');
    const second = await c.client.account.recoverBegin({ username: old.username, recoveryCode });
    await c.client.account.recoverFinish({ password: 'pw-bb', code: world.nextTotp(second.totp.secret) });
    expect((await c.client.account.status()).state).toBe('signed_in');
  });
});

describe('a hostile server replaying an older backup under a current version label', () => {
  /** An account whose backup is at version 2; returns the version-1 ciphertext a hostile server would replay. */
  async function replayed(name: string): Promise<{ old: TestClient; recoveryCode: string; stale: Uint8Array }> {
    const old = world.newClient(name);
    const { recoveryCode } = await world.signUp(old);
    const stale = (await old.core.api.getBackup()).backup;
    const a = (await loadAccount(old.store))!;
    await old.store.batch([put(keys.contact('carol_peer'), contact('carol_peer', peerKey)), put(keys.account, { ...a, backupDirty: true })]);
    expect(await old.core.queue.run(() => uploadBackup(old.core))).toBe('uploaded');
    expect((await old.core.api.getBackup()).version).toBe(2);
    return { old, recoveryCode, stale };
  }

  it('restore is bad_response and stores nothing', async () => {
    const { old, recoveryCode, stale } = await replayed('rpr');
    const fresh = await awaiting(old);
    fresh.core.api.getBackup = async () => ({ backup: stale, version: 2 });
    expect(await code(fresh.client.account.restore({ recoveryCode }))).toBe('bad_response');
    expect(Object.keys(await fresh.store.snapshot())).toEqual([keys.awaitingIdentity]);
  });

  it('enableBackup is bad_response and keeps the old state', async () => {
    const { old, recoveryCode, stale } = await replayed('rpe');
    const a = (await loadAccount(old.store))!;
    const { backupKey: _k, ...legacy } = a;
    await old.store.batch([put(keys.account, legacy)]);
    old.core.api.getBackup = async () => ({ backup: stale, version: 2 });
    expect(await code(old.client.account.enableBackup({ recoveryCode }))).toBe('bad_response');
    expect((await loadAccount(old.store))!.backupKey).toBeUndefined();
  });

  it('newRecoveryCode is bad_response and posts nothing', async () => {
    const { old, stale } = await replayed('rpn');
    old.core.api.getBackup = async () => ({ backup: stale, version: 2 });
    let posted = 0;
    const real = old.core.api.putRecovery.bind(old.core.api);
    old.core.api.putRecovery = (r) => {
      posted++;
      return real(r);
    };
    expect(await code(old.client.account.newRecoveryCode({ password: old.password }))).toBe('bad_response');
    expect(posted).toBe(0);
  });

  it('recoverBegin (R2) is bad_response and keeps nothing', async () => {
    const { old, recoveryCode, stale } = await replayed('rp2');
    const c = world.newClient();
    c.username = old.username;
    const real = c.core.api.recoveryStart.bind(c.core.api);
    c.core.api.recoveryStart = async (r) => ({ ...(await real(r)), backup: toBase64Url(stale) });
    expect(await code(c.client.account.recoverBegin({ username: old.username, recoveryCode }))).toBe('bad_response');
    expect(await code(c.client.account.recoverFinish({ password: 'pw-xx', code: '000000' }))).toBe('invalid_state');
    expect(Object.keys(await c.store.snapshot())).toEqual([]);
  });

  it('checkBackup is bad_response', async () => {
    const { old, stale } = await replayed('rpc');
    old.core.api.getBackup = async () => ({ backup: stale, version: 2 });
    expect(await code(old.client.account.checkBackup())).toBe('bad_response');
  });
});

describe('checkBackup', () => {
  it('learns that the stored key is outdated, and clears it again when the key opens the backup', async () => {
    const { old, recoveryCode } = await oldDevice('cb');
    expect(await old.client.account.checkBackup()).toEqual({ state: 'on' });
    expect((await loadAccount(old.store))!.backupKeyOutdated).toBeUndefined();

    // Another device re-keyed the backup: the stored key no longer opens it, with no upload attempt on this device.
    const other = await world.addDevice(old);
    await other.client.account.newRecoveryCode({ password: other.password });
    expect(await old.client.account.backupState()).toEqual({ state: 'on' });
    expect(await old.client.account.checkBackup()).toEqual({ state: 'off', reason: 'key_outdated' });
    expect(await old.client.account.backupState()).toEqual({ state: 'off', reason: 'key_outdated' });

    // The old code no longer opens it either; the current key (as `enableBackup` would store) does.
    const a = (await loadAccount(other.store))!;
    await old.store.batch([put(keys.account, { ...(await loadAccount(old.store))!, backupKey: a.backupKey! })]);
    expect(await old.client.account.checkBackup()).toEqual({ state: 'on' });
    expect((await loadAccount(old.store))!.backupKeyOutdated).toBeUndefined();
    expect(recoveryCode).toBeTruthy();
  });

  it('falls back to the stored state when the server cannot be reached; no key is no_key', async () => {
    const { old } = await oldDevice('cbo');
    old.core.api.getBackup = async () => {
      throw new OrbitError('network');
    };
    expect(await old.client.account.checkBackup()).toEqual({ state: 'on' });
    const a = (await loadAccount(old.store))!;
    await old.store.batch([put(keys.account, { ...a, backupKeyOutdated: true })]);
    expect(await old.client.account.checkBackup()).toEqual({ state: 'off', reason: 'key_outdated' });
    const { backupKey: _k, ...legacy } = (await loadAccount(old.store))!;
    await old.store.batch([put(keys.account, legacy)]);
    expect(await old.client.account.checkBackup()).toEqual({ state: 'off', reason: 'no_key' });
    expect(await code(world.newClient().client.account.checkBackup())).toBe('not_signed_in');
  });
});

describe('recoverBegin against a signed-out local account (M5)', () => {
  it('a backup version below the local mark is bad_response', async () => {
    const { old, recoveryCode } = await oldDevice('m5');
    const a = (await loadAccount(old.store))!;
    await old.client.account.logout();
    await old.store.batch([put(keys.account, { ...(await loadAccount(old.store))!, backupVersion: a.backupVersion + 5 })]);
    expect(await code(old.client.account.recoverBegin({ username: old.username, recoveryCode }))).toBe('bad_response');
  });
});

describe('newRecoveryCode with an outdated stored key (T12)', () => {
  it('builds the new backup from local contacts only', async () => {
    const { old, recoveryCode: oldCode } = await oldDevice('t12');
    const a = (await loadAccount(old.store))!;
    // Contacts held only in the old server copy are not known here; the stored key no longer opens it.
    await old.store.batch([put(keys.account, { ...a, backupKey: toBase64Url(deriveRecoveryKeys(generateRecoveryCode()).backupKey) })]);
    await old.store.batch([del(keys.contact('carol_peer')), put(keys.contact('dina_peer'), contact('dina_peer', peerKey))]);
    const { recoveryCode } = await old.client.account.newRecoveryCode({ password: old.password });
    const got = await old.core.api.getBackup();
    const text = new TextDecoder().decode(decryptBackup(deriveRecoveryKeys(recoveryCode).backupKey, got.backup));
    expect(text).toContain('dina_peer');
    expect(text).not.toContain('carol_peer');
    expect(oldCode).toBeTruthy();
  });
});
