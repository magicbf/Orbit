import { decryptBackup, deriveRecoveryKeys, encryptBackup, fromBase64Url, randomBytes, toBase64Url, utf8 } from '@orbit/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { markOwnList } from '../src/account';
import { decodeBackup, encodeBackup, mergeBackup, restoredContacts, uploadBackup, type BackupContent } from '../src/backup';
import { OrbitError } from '../src/errors';
import { keys, loadAccount, newContact, put, readJson, type AccountRecord, type ContactRecord } from '../src/state';
import { createWorld, type TestClient, type World } from './helpers/world';

let world: World;

beforeAll(async () => {
  world = await createWorld();
});

afterAll(async () => {
  await world.close();
});

const key = (): string => toBase64Url(randomBytes(32));
const IDENTITY = toBase64Url(randomBytes(64));

function contact(username: string, identityKey: string | null, updatedAt = 5): ContactRecord {
  return { ...newContact(username), identityKey, updatedAt };
}

function content(over: Partial<BackupContent> = {}): BackupContent {
  return { v: 4, identityPrivateKey: IDENTITY, contacts: [], ownListVersion: 0, seq: 1, ...over };
}

async function code(p: Promise<unknown>): Promise<string | undefined> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  return e instanceof OrbitError ? e.code : e === undefined ? undefined : 'not_orbit_error';
}

async function account(c: TestClient): Promise<AccountRecord> {
  const a = await loadAccount(c.store);
  if (a === undefined) throw new Error('no account');
  return a;
}

/** The server's backup as the account's own key opens it. */
async function serverBackup(c: TestClient): Promise<{ content: BackupContent; version: number }> {
  const a = await account(c);
  const got = await c.core.api.getBackup();
  return { content: decodeBackup(decryptBackup(fromBase64Url(a.backupKey!), got.backup)), version: got.version };
}

async function pin(c: TestClient, username: string, identityKey: string): Promise<void> {
  const a = await account(c);
  await c.store.batch([put(keys.contact(username), contact(username, identityKey)), put(keys.account, { ...a, backupDirty: true })]);
}

function v3(over: Record<string, unknown>): Uint8Array {
  return utf8(JSON.stringify({ v: 3, identityPrivateKey: IDENTITY, contacts: [], ownListVersion: 0, seq: 1, ...over }));
}

describe('codec', () => {
  it('round-trips v3 with decisions, verification and profile keys', () => {
    const k = key();
    const c = content({
      contacts: [
        { username: 'alice_1', identityKey: k, updatedAt: 9, state: 'trusted', verified: true, verifiedKey: k, profileKey: key() },
        { username: 'bob_1', identityKey: key(), updatedAt: 3, state: 'blocked' },
        { username: 'cy_1', identityKey: key(), updatedAt: 4 },
      ],
      ownListVersion: 4,
      profileKey: key(),
    });
    expect(decodeBackup(encodeBackup(c))).toEqual(c);
  });

  it('decodes a v2 box with the new fields absent', () => {
    const k = key();
    const plain = utf8(JSON.stringify({ v: 2, identityPrivateKey: IDENTITY, contacts: [{ username: 'alice_1', identityKey: k, updatedAt: 9 }], ownListVersion: 4, seq: 3 }));
    expect(decodeBackup(plain)).toEqual({ v: 4, identityPrivateKey: IDENTITY, contacts: [{ username: 'alice_1', identityKey: k, updatedAt: 9 }], ownListVersion: 4, seq: 3 });
  });

  it('decodes v1 with no contacts', () => {
    const plain = utf8(JSON.stringify({ v: 1, identityPrivateKey: IDENTITY }));
    expect(decodeBackup(plain)).toEqual({ v: 4, identityPrivateKey: IDENTITY, contacts: [], ownListVersion: 0, seq: null });
  });

  it.each([
    ['not json', utf8('{')],
    ['not an object', utf8('[]')],
    ['unknown version', utf8(JSON.stringify({ v: 5, identityPrivateKey: IDENTITY }))],
    ['no identity', utf8(JSON.stringify({ v: 2, contacts: [], ownListVersion: 0 }))],
    ['short identity', utf8(JSON.stringify({ v: 2, identityPrivateKey: key(), contacts: [], ownListVersion: 0 }))],
    ['no seq', utf8(JSON.stringify({ v: 2, identityPrivateKey: IDENTITY, contacts: [], ownListVersion: 0 }))],
    ['bad seq', utf8(JSON.stringify({ v: 2, identityPrivateKey: IDENTITY, contacts: [], ownListVersion: 0, seq: -1 }))],
    ['bad mark', utf8(JSON.stringify({ v: 2, identityPrivateKey: IDENTITY, contacts: [], ownListVersion: -1 }))],
    ['bad contact key', utf8(JSON.stringify({ v: 2, identityPrivateKey: IDENTITY, contacts: [{ username: 'bob_1', identityKey: 'x', updatedAt: 1 }], ownListVersion: 0 }))],
    ['bad username', utf8(JSON.stringify({ v: 2, identityPrivateKey: IDENTITY, contacts: [{ username: 'Bob!', identityKey: key(), updatedAt: 1 }], ownListVersion: 0 }))],
    ['invalid utf-8', Uint8Array.of(0xff, 0xfe)],
    ['unknown contact state', v3({ contacts: [{ username: 'bob_1', identityKey: key(), updatedAt: 1, state: 'request' }] })],
    ['verified without a key', v3({ contacts: [{ username: 'bob_1', identityKey: key(), updatedAt: 1, verified: true }] })],
    ['short verified key', v3({ contacts: [{ username: 'bob_1', identityKey: key(), updatedAt: 1, verified: true, verifiedKey: 'x' }] })],
    ['short contact profile key', v3({ contacts: [{ username: 'bob_1', identityKey: key(), updatedAt: 1, profileKey: 'x' }] })],
    ['short own profile key', v3({ profileKey: 'x' })],
  ])('rejects %s as bad_response', async (_name, plain) => {
    expect(await code(Promise.resolve().then(() => decodeBackup(plain)))).toBe('bad_response');
  });
});

describe('merge', () => {
  it('adds a contact only the backup has', () => {
    const k = key();
    const r = mergeBackup({ contacts: [], ownListVersion: 0 }, content({ contacts: [{ username: 'bob_1', identityKey: k, updatedAt: 3 }] }));
    expect(r.contactsToAdd).toEqual([{ username: 'bob_1', identityKey: k, updatedAt: 3 }]);
    expect(r.content.contacts).toEqual(r.contactsToAdd);
  });

  it('keeps the local pin over a different one in the backup, and writes it back', () => {
    const local = key();
    const r = mergeBackup(
      { contacts: [contact('bob_1', local, 2)], ownListVersion: 0 },
      content({ contacts: [{ username: 'bob_1', identityKey: key(), updatedAt: 99 }] }),
    );
    expect(r.contactsToAdd).toEqual([]);
    expect(r.content.contacts).toEqual([{ username: 'bob_1', identityKey: local, updatedAt: 2 }]);
  });

  it('takes the larger own-list version and leaves out contacts without a pin', () => {
    const r = mergeBackup({ contacts: [contact('bob_1', null)], ownListVersion: 7 }, content({ ownListVersion: 3 }));
    expect(r.content.ownListVersion).toBe(7);
    expect(r.content.contacts).toEqual([]);
    expect(mergeBackup({ contacts: [], ownListVersion: 1 }, content({ ownListVersion: 3 })).content.ownListVersion).toBe(3);
  });

  it('restores contacts as trusted under their pins', () => {
    const k = key();
    const [c] = restoredContacts(content({ contacts: [{ username: 'bob_1', identityKey: k, updatedAt: 1 }] }), 50);
    expect(c).toMatchObject({ username: 'bob_1', identityKey: k, state: 'trusted', changedKey: null, updatedAt: 50 });
  });
});

describe('merge, v3', () => {
  it('leaves requests out and writes a blocked contact with its pin only', () => {
    const k = key();
    const kb = key();
    const blocked: ContactRecord = { ...contact('bob_1', kb), state: 'blocked', profileKey: key(), verified: true, verifiedKey: kb };
    const request: ContactRecord = { ...contact('rq_1', key()), state: 'request', requestCount: 2 };
    const r = mergeBackup({ contacts: [contact('al_1', k), blocked, request], ownListVersion: 0 }, content());
    expect(r.content.contacts).toEqual([
      { username: 'al_1', identityKey: k, updatedAt: 5 },
      { username: 'bob_1', identityKey: kb, updatedAt: 5, state: 'blocked' },
    ]);
  });

  it('writes the profile key and the verification of a contact only while the verified key is the pin', () => {
    const k = key();
    const pk = key();
    const good: ContactRecord = { ...contact('al_1', k), profileKey: pk, verified: true, verifiedKey: k };
    const stale: ContactRecord = { ...contact('bo_1', k), verified: true, verifiedKey: key() };
    const r = mergeBackup({ contacts: [good, stale], ownListVersion: 0 }, content());
    expect(r.content.contacts).toEqual([
      { username: 'al_1', identityKey: k, updatedAt: 5, profileKey: pk, verified: true, verifiedKey: k },
      { username: 'bo_1', identityKey: k, updatedAt: 5 },
    ]);
  });

  it('keeps the local state of a contact over the backup\'s and carries the own profile key (local first)', () => {
    const k = key();
    const remote = content({
      profileKey: key(),
      contacts: [{ username: 'bob_1', identityKey: k, updatedAt: 1, state: 'trusted' }],
    });
    const local = key();
    const r = mergeBackup({ contacts: [{ ...contact('bob_1', k), state: 'blocked' }], ownListVersion: 0, profileKey: local }, remote);
    expect(r.contactsToAdd).toEqual([]);
    expect(r.content.contacts[0]).toMatchObject({ state: 'blocked' });
    expect(r.content.profileKey).toBe(local);
    expect(mergeBackup({ contacts: [], ownListVersion: 0 }, remote).content.profileKey).toBe(remote.profileKey);
  });

  it('a blocked entry only in the backup is carried by a restore but not by an upload (an unblock stays)', () => {
    const remote = content({ contacts: [{ username: 'bob_1', identityKey: key(), updatedAt: 1, state: 'blocked' }] });
    expect(mergeBackup({ contacts: [], ownListVersion: 0 }, remote).content.contacts.map((c) => c.username)).toEqual(['bob_1']);
    const up = mergeBackup({ contacts: [], ownListVersion: 0 }, remote, { carryBlocked: false });
    expect(up.content.contacts).toEqual([]);
    expect(up.contactsToAdd).toEqual([]);
  });

  it('a local request counts as absent: the backup\'s entry for the name is taken', () => {
    const k = key();
    const r = mergeBackup({ contacts: [{ ...contact('bob_1', k), state: 'request' }], ownListVersion: 0 }, content({ contacts: [{ username: 'bob_1', identityKey: k, updatedAt: 1 }] }));
    expect(r.contactsToAdd.map((c) => c.username)).toEqual(['bob_1']);
  });

  it('restores blocked with the pin only, trusted with the verification of an unchanged pin only', () => {
    const k = key();
    const [a, b, c] = restoredContacts(
      content({
        contacts: [
          { username: 'a_1', identityKey: k, updatedAt: 1, state: 'trusted', verified: true, verifiedKey: k, profileKey: key() },
          { username: 'b_1', identityKey: key(), updatedAt: 1, state: 'blocked', profileKey: key() },
          { username: 'c_1', identityKey: k, updatedAt: 1, verified: true, verifiedKey: key() },
        ],
      }),
      50,
    );
    expect(a).toMatchObject({ state: 'trusted', verified: true, verifiedKey: k });
    expect(a!.profileKey).toBeDefined();
    expect(b).toMatchObject({ state: 'blocked' });
    expect(b!.profileKey).toBeUndefined();
    expect(c).toMatchObject({ state: 'trusted' });
    expect(c!.verified).toBeUndefined();
    expect(c!.verifiedKey).toBeUndefined();
  });
});

describe('against the server', () => {
  it('sign-up stores the backup key and a v3 backup', async () => {
    const c = world.newClient('bk');
    const { recoveryCode } = await world.signUp(c);
    const a = await account(c);
    expect(a.backupKey).toBe(toBase64Url(deriveRecoveryKeys(recoveryCode).backupKey));
    const got = await c.core.api.getBackup();
    const decoded = decodeBackup(decryptBackup(deriveRecoveryKeys(recoveryCode).backupKey, got.backup));
    expect(decoded).toEqual({ v: 4, identityPrivateKey: a.identityPrivateKey, contacts: [], ownListVersion: 1, seq: 1 });
  });

  it('uploads this device\'s contacts and clears the dirty mark', async () => {
    const c = world.newClient('up');
    await world.signUp(c);
    const k = key();
    await pin(c, 'carol_1', k);
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('uploaded');
    const { content: got, version } = await serverBackup(c);
    expect(got.contacts).toEqual([{ username: 'carol_1', identityKey: k, updatedAt: 5 }]);
    const a = await account(c);
    expect(a.backupDirty).toBe(false);
    expect(a.backupVersion).toBe(version);
    expect(version).toBe(2);
  });

  it('two devices pin different contacts and upload at once: both succeed, no pin changes', async () => {
    const first = world.newClient('two');
    await world.signUp(first);
    const second = await world.addDevice(first);
    const kA = key();
    const kB = key();
    await pin(first, 'dave_1', kA);
    await pin(second, 'erin_1', kB);
    const results = await Promise.all([first, second].map((d) => d.core.queue.run(() => uploadBackup(d.core))));
    expect(results).toEqual(['uploaded', 'uploaded']);
    const names = (await serverBackup(first)).content.contacts.map((x) => [x.username, x.identityKey]);
    expect(names).toEqual([
      ['dave_1', kA],
      ['erin_1', kB],
    ]);
    // Each device's own pin is unchanged; the backup only added what it lacked, as `trusted`.
    expect((await readJson<ContactRecord>(first.store, keys.contact('dave_1')))?.identityKey).toBe(kA);
    expect((await readJson<ContactRecord>(second.store, keys.contact('erin_1')))?.identityKey).toBe(kB);
    // A later upload by the device that lost the race brings the other pin over.
    await second.core.queue.run(() => uploadBackup(second.core));
    await first.core.queue.run(() => uploadBackup(first.core));
    expect((await readJson<ContactRecord>(first.store, keys.contact('erin_1')))).toMatchObject({ identityKey: kB, state: 'trusted' });
    expect((await readJson<ContactRecord>(second.store, keys.contact('dave_1')))).toMatchObject({ identityKey: kA, state: 'trusted' });
  });

  it('a backup under another key is key_outdated: nothing uploaded, still dirty, flagged', async () => {
    const c = world.newClient('old');
    await world.signUp(c);
    const before = await c.core.api.getBackup();
    const a = await account(c);
    await c.store.batch([put(keys.account, { ...a, backupKey: key(), backupDirty: true })]);
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('key_outdated');
    const after = await c.core.api.getBackup();
    expect(after.version).toBe(before.version);
    expect(toBase64Url(after.backup)).toBe(toBase64Url(before.backup));
    expect(await account(c)).toMatchObject({ backupDirty: true, backupKeyOutdated: true });
  });

  it('a server version below the stored high-water mark is bad_response and uploads nothing', async () => {
    const c = world.newClient('low');
    await world.signUp(c);
    const a = await account(c);
    await c.store.batch([put(keys.account, { ...a, backupVersion: 9, backupDirty: true })]);
    expect(await code(c.core.queue.run(() => uploadBackup(c.core)))).toBe('bad_response');
    expect((await c.core.api.getBackup()).version).toBe(1);
  });

  it('a server replaying an older ciphertext under a current version label is bad_response and uploads nothing', async () => {
    const c = world.newClient('rpl');
    await world.signUp(c);
    const stale = (await c.core.api.getBackup()).backup;
    await pin(c, 'ivy_1', key());
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('uploaded');
    await pin(c, 'jon_1', key());
    c.core.api.getBackup = async () => ({ backup: stale, version: 2 });
    let puts = 0;
    const real = c.core.api.putBackup.bind(c.core.api);
    c.core.api.putBackup = (b, base) => {
      puts++;
      return real(b, base);
    };
    expect(await code(c.core.queue.run(() => uploadBackup(c.core)))).toBe('bad_response');
    expect(puts).toBe(0);
    expect(await account(c)).toMatchObject({ backupDirty: true, backupVersion: 2 });
  });

  it('writes the version the server stores as seq', async () => {
    const c = world.newClient('seq');
    await world.signUp(c);
    expect((await serverBackup(c)).content.seq).toBe(1);
    await pin(c, 'kay_1', key());
    await c.core.queue.run(() => uploadBackup(c.core));
    const got = await serverBackup(c);
    expect(got).toMatchObject({ version: 2, content: { seq: 2 } });
  });

  it('a version_conflict re-reads and retries; three conflicts in a row throw', async () => {
    const c = world.newClient('vc');
    await world.signUp(c);
    await pin(c, 'lee_1', key());
    const real = c.core.api.putBackup.bind(c.core.api);
    let calls = 0;
    c.core.api.putBackup = async (b, base) => {
      calls++;
      if (calls === 1) throw new OrbitError('version_conflict');
      return real(b, base);
    };
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('uploaded');
    expect(calls).toBe(2);
    await pin(c, 'mia_1', key());
    c.core.api.putBackup = async () => {
      calls++;
      throw new OrbitError('version_conflict');
    };
    calls = 0;
    expect(await code(c.core.queue.run(() => uploadBackup(c.core)))).toBe('version_conflict');
    expect(calls).toBe(3);
  });

  it('a backup with a higher own-list mark raises this device\'s mark', async () => {
    const c = world.newClient('mk');
    await world.signUp(c);
    const a = await account(c);
    const box = encryptBackup(
      fromBase64Url(a.backupKey!),
      encodeBackup({ v: 4, identityPrivateKey: a.identityPrivateKey, contacts: [], ownListVersion: 9, seq: 2 }),
    );
    await c.core.api.putBackup(box, 1);
    await c.store.batch([put(keys.account, { ...a, backupDirty: true })]);
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('uploaded');
    expect((await account(c)).ownListVersion).toBe(9);
    expect((await serverBackup(c)).content.ownListVersion).toBe(9);
  });

  it('without a backup key nothing is uploaded', async () => {
    const c = world.newClient('off');
    await world.signUp(c);
    const a = await account(c);
    const { backupKey: _k, ...rest } = a;
    await c.store.batch([put(keys.account, rest)]);
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('off');
    expect((await c.core.api.getBackup()).version).toBe(1);
  });

  it('a backup written by sign-up before v2 (v1 plaintext) is merged and upgraded to v4', async () => {
    const c = world.newClient('v1');
    await world.signUp(c);
    const a = await account(c);
    const v1 = encryptBackup(fromBase64Url(a.backupKey!), utf8(JSON.stringify({ v: 1, identityPrivateKey: a.identityPrivateKey })));
    await c.core.api.putBackup(v1, 1);
    await c.store.batch([put(keys.account, { ...a, backupVersion: 2 })]);
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('uploaded');
    expect((await serverBackup(c)).content.v).toBe(4);
  });

  it('start() uploads a pending backup', async () => {
    const c = world.newClient('st');
    await world.signUp(c);
    const k = key();
    await pin(c, 'fay_1', k);
    await c.client.start();
    try {
      expect((await serverBackup(c)).content.contacts.map((x) => x.username)).toEqual(['fay_1']);
      expect((await account(c)).backupDirty).toBe(false);
    } finally {
      await c.client.stop();
    }
  });

  it('a change while running uploads after 2 000 ms, once', async () => {
    const c = world.newClient('db');
    await world.signUp(c);
    await c.client.start();
    try {
      // start() marks the backup for the profile key it generates and uploads it.
      await expect.poll(async () => (await account(c)).backupDirty, { timeout: 15_000, interval: 20 }).toBe(false);
      const base = (await serverBackup(c)).version;
      await pin(c, 'gus_1', key());
      c.core.backupChanged?.();
      await c.clock.advance(1_999);
      expect((await serverBackup(c)).version).toBe(base);
      await c.clock.advance(1);
      await c.core.queue.idle();
      expect((await serverBackup(c)).content.contacts.map((x) => x.username)).toEqual(['gus_1']);
      expect((await serverBackup(c)).version).toBe(base + 1);
    } finally {
      await c.client.stop();
    }
  });

  it('a raised own-list mark makes the backup pending', async () => {
    const c = world.newClient('ol');
    await world.signUp(c);
    await c.store.batch([put(keys.account, { ...(await account(c)), backupDirty: false })]);
    await markOwnList(c.core, 5);
    expect(await account(c)).toMatchObject({ ownListVersion: 5, backupDirty: true });
  });

  it('uploads decisions, never a request, and marks the backup for every change a contact backup carries', async () => {
    const c = world.newClient('v3');
    await world.signUp(c);
    const kc = key();
    const kb = key();
    const kr = key();
    const clean = async (): Promise<void> => {
      await c.store.batch([put(keys.account, { ...(await account(c)), backupDirty: false })]);
    };
    await c.store.batch([
      put(keys.contact('carol_1'), contact('carol_1', kc)),
      put(keys.contact('req_1'), { ...contact('req_1', kr), state: 'request', requestCount: 1 }),
    ]);
    // Verification marks the backup.
    await clean();
    await c.client.contacts.verify('carol_1');
    expect((await account(c)).backupDirty).toBe(true);
    // Blocking a request: it enters the backup as blocked, with its pin only.
    await c.client.contacts.block('req_1');
    await c.store.batch([put(keys.contact('bob_1'), contact('bob_1', kb))]);
    await c.client.contacts.block('bob_1');
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('uploaded');
    const got = (await serverBackup(c)).content;
    expect(got.contacts).toMatchObject([
      { username: 'bob_1', identityKey: kb, state: 'blocked' },
      { username: 'carol_1', identityKey: kc, verified: true, verifiedKey: kc },
      { username: 'req_1', identityKey: kr, state: 'blocked' },
    ]);
    expect(got.contacts[0]!.verified).toBeUndefined();
    // Unblocking leaves the backup; a blank request is never in it.
    await clean();
    await c.client.contacts.unblock('bob_1');
    expect((await account(c)).backupDirty).toBe(true);
    await c.core.queue.run(() => uploadBackup(c.core));
    expect((await serverBackup(c)).content.contacts.map((x) => x.username)).toEqual(['carol_1', 'req_1']);
  });

  it('carries the own profile key: generating it marks the backup, and start() uploads it', async () => {
    const c = world.newClient('pk', { shareProfileKey: true });
    await world.signUp(c);
    await c.client.start();
    try {
      await expect.poll(async () => (await account(c)).deliveryTokenRegistered, { timeout: 15_000, interval: 20 }).toBe(true);
      await expect.poll(async () => (await serverBackup(c)).content.profileKey, { timeout: 15_000, interval: 20 }).toBe((await account(c)).profileKey);
    } finally {
      await c.client.stop();
    }
  });

  it('leaves the own profile key out while a rotation is pending', async () => {
    const c = world.newClient('rp');
    await world.signUp(c);
    await c.store.batch([put(keys.account, { ...(await account(c)), profileKey: key(), rotationPending: true, backupDirty: true })]);
    await c.core.queue.run(() => uploadBackup(c.core));
    expect((await serverBackup(c)).content.profileKey).toBeUndefined();
  });
});
