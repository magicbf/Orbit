import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/memory-store';
import {
  del,
  keys,
  listJson,
  loadAccount,
  newContact,
  put,
  readJson,
  requireSignedIn,
  type AccountRecord,
  type AwaitingIdentityRecord,
  type ContactRecord,
  type HeldRecord,
  type MessageRecord,
  type OneTimePreKeyRecord,
  type OutboxRecord,
  type PendingSignupRecord,
  type SeenRecord,
  type SignedPreKeyRecord,
} from '../src/state';

const account: AccountRecord = {
  v: 1,
  username: 'alice',
  identityPrivateKey: 'AAAA',
  deviceId: 1,
  token: 'tok',
  setup: 'complete',
  nextSignedPreKeyId: 2,
  nextOneTimePreKeyId: 101,
  leftoverDeviceId: null,
  backupVersion: 1,
};

function sorted(list: string[]): string[] {
  return [...list].sort();
}

describe('key builders', () => {
  it('has the fixed keys and prefixes', () => {
    expect(keys.account).toBe('account');
    expect(keys.pendingSignup).toBe('pending-signup');
    expect(keys.signedPreKeyPrefix).toBe('prekey/signed/');
    expect(keys.oneTimePreKeyPrefix).toBe('prekey/otp/');
    expect(keys.contactPrefix).toBe('contact/');
    expect(keys.seenPrefix).toBe('seen/');
    expect(keys.outboxPrefix).toBe('outbox/');
  });

  it('pads ids to ten digits and sorts them numerically', () => {
    expect(keys.signedPreKey(7)).toBe('prekey/signed/0000000007');
    expect(keys.oneTimePreKey(2) < keys.oneTimePreKey(10)).toBe(true);
    expect(keys.oneTimePreKey(4_294_967_295)).toBe('prekey/otp/4294967295');
  });

  it('message keys sort chronologically across a digit boundary', () => {
    const a = keys.message('bob', 999_999_999_999, 'x');
    const b = keys.message('bob', 1_000_000_000_000, 'a');
    expect(a).toBe('message/bob/000999999999999-x');
    expect(a < b).toBe(true);
    expect(keys.messagePrefix('bob')).toBe('message/bob/');
  });

  it('messagePrefix does not match another conversation that starts the same way', async () => {
    const store = new MemoryStore();
    await store.batch([
      put(keys.message('bob', 1, 'a'), {}),
      put(keys.message('bobby', 1, 'a'), {}),
      put(keys.message('bob', 2, 'b'), {}),
    ]);
    const list = await store.list(keys.messagePrefix('bob'));
    expect(list.map((e) => e.key)).toEqual([keys.message('bob', 1, 'a'), keys.message('bob', 2, 'b')]);
  });

  it('sessionPrefix does not match another user and device ids sort numerically', async () => {
    const store = new MemoryStore();
    await store.batch([
      put(keys.session('bob', 10), {}),
      put(keys.session('bob', 2), {}),
      put(keys.session('bobby', 1), {}),
    ]);
    expect(keys.sessionPrefix('bob')).toBe('session/bob/');
    expect(keys.session('bob', 2)).toBe('session/bob/0000000002');
    const list = await store.list(keys.sessionPrefix('bob'));
    expect(list.map((e) => e.key)).toEqual([keys.session('bob', 2), keys.session('bob', 10)]);
  });

  it('outbox, held, seen and contact keys', () => {
    expect(keys.outbox(5, 'id1')).toBe('outbox/000000000000005-id1');
    expect(keys.outbox(999_999_999_999, 'z') < keys.outbox(1_000_000_000_000, 'a')).toBe(true);
    expect(keys.held('bob', 3)).toBe('held/bob/000003');
    expect(keys.heldPrefix('bob')).toBe('held/bob/');
    expect(keys.held('bob', 9) < keys.held('bob', 10)).toBe(true);
    expect(keys.seen('bob', 'm1')).toBe('seen/bob/m1');
    expect(keys.contact('bob')).toBe('contact/bob');
  });

  it('refuses values that would break ordering', () => {
    expect(() => keys.signedPreKey(-1)).toThrow();
    expect(() => keys.signedPreKey(1.5)).toThrow();
    expect(() => keys.held('bob', 1_000_000)).toThrow();
    expect(() => keys.message('bob', Number.NaN, 'x')).toThrow();
  });

  it('keeps the sort order the list relies on', () => {
    const k = [keys.oneTimePreKey(10), keys.oneTimePreKey(2), keys.oneTimePreKey(33)];
    expect(sorted(k)).toEqual([keys.oneTimePreKey(2), keys.oneTimePreKey(10), keys.oneTimePreKey(33)]);
  });
});

describe('put, del, readJson, listJson', () => {
  it('builds store ops', () => {
    expect(put('k', { a: 1 })).toEqual({ type: 'put', key: 'k', value: '{"a":1}' });
    expect(del('k')).toEqual({ type: 'del', key: 'k' });
  });

  it('round-trips every record type', async () => {
    const store = new MemoryStore();
    const signed: SignedPreKeyRecord = { id: 1, privateKey: 'a', publicKey: 'b', signature: 'c', createdAt: 5, retiredAt: null };
    const otp: OneTimePreKeyRecord = { id: 2, privateKey: 'a', publicKey: 'b' };
    const pending: PendingSignupRecord = { v: 1, username: 'alice', salt: 's', identityPrivateKey: 'k', backup: 'b', createdAt: 1 };
    const contact: ContactRecord = { ...newContact('bob'), identityKey: 'ik', lastMessage: { at: 1, id: 'x' }, deviceIds: [1, 2] };
    const message: MessageRecord = { v: 1, id: 'x', conversation: 'bob', direction: 'out', body: 'hi', at: 1, status: 'queued', reason: null };
    const seen: SeenRecord = { t: 99 };
    const held: HeldRecord = { envelope: 'e', at: 3 };
    const outbox: OutboxRecord = {
      v: 1,
      id: 'x',
      at: 1,
      to: 'bob',
      legs: [{ target: 'bob', version: 1, envelopes: [{ deviceId: 1, envelope: 'e' }], done: false }],
      attempts: 0,
      nextAttemptAt: 0,
      reason: null,
      staleStreak: 0,
    };
    const cases: [string, unknown][] = [
      [keys.account, account],
      [keys.signedPreKey(1), signed],
      [keys.oneTimePreKey(2), otp],
      [keys.pendingSignup, pending],
      [keys.contact('bob'), contact],
      [keys.message('bob', 1, 'x'), message],
      [keys.seen('bob', 'x'), seen],
      [keys.held('bob', 0), held],
      [keys.outbox(1, 'x'), outbox],
    ];
    await store.batch(cases.map(([k, v]) => put(k, v)));
    for (const [k, v] of cases) expect(await readJson(store, k)).toEqual(v);
  });

  it('readJson of a missing key is undefined', async () => {
    expect(await readJson(new MemoryStore(), 'nope')).toBeUndefined();
  });

  it('readJson of corrupt JSON rejects invalid_state', async () => {
    const store = new MemoryStore();
    await store.batch([{ type: 'put', key: 'k', value: '{bad' }]);
    await expect(readJson(store, 'k')).rejects.toMatchObject({ code: 'invalid_state', message: 'invalid_state' });
  });

  it('listJson parses values in key order and rejects corrupt entries without echoing them', async () => {
    const store = new MemoryStore();
    await store.batch([put('p/2', { n: 2 }), put('p/1', { n: 1 }), put('q/1', { n: 9 })]);
    expect(await listJson<{ n: number }>(store, 'p/')).toEqual([
      { key: 'p/1', value: { n: 1 } },
      { key: 'p/2', value: { n: 2 } },
    ]);
    await store.batch([{ type: 'put', key: 'p/3', value: 'secret{' }]);
    const err = await listJson(store, 'p/').catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid_state' });
    expect(String((err as Error).message)).not.toContain('secret');
  });
});

describe('account helpers', () => {
  it('loadAccount', async () => {
    const store = new MemoryStore();
    expect(await loadAccount(store)).toBeUndefined();
    await store.batch([put(keys.account, account)]);
    expect(await loadAccount(store)).toEqual(account);
  });

  it('requireSignedIn rejects not_signed_in with no account', async () => {
    await expect(requireSignedIn(new MemoryStore())).rejects.toMatchObject({ code: 'not_signed_in' });
  });

  it('requireSignedIn rejects when token or deviceId is null', async () => {
    const store = new MemoryStore();
    await store.batch([put(keys.account, { ...account, token: null })]);
    await expect(requireSignedIn(store)).rejects.toMatchObject({ code: 'not_signed_in' });
    await store.batch([put(keys.account, { ...account, deviceId: null })]);
    await expect(requireSignedIn(store)).rejects.toMatchObject({ code: 'not_signed_in' });
  });

  it('requireSignedIn rejects a token or device id that is missing or not the right type', async () => {
    const store = new MemoryStore();
    for (const bad of [{ token: undefined }, { token: 5 }, { deviceId: undefined }, { deviceId: '1' }]) {
      await store.batch([put(keys.account, { ...account, ...bad })]);
      await expect(requireSignedIn(store)).rejects.toMatchObject({ code: 'not_signed_in' });
    }
  });

  it('requireSignedIn returns the account with a device id and token', async () => {
    const store = new MemoryStore();
    await store.batch([put(keys.account, account)]);
    const a = await requireSignedIn(store);
    expect(a.deviceId).toBe(1);
    expect(a.token).toBe('tok');
    expect(a.username).toBe('alice');
  });

  it('newContact starts unpinned and trusted', () => {
    expect(newContact('bob')).toEqual({
      v: 1,
      username: 'bob',
      identityKey: null,
      state: 'trusted',
      changedKey: null,
      listVersion: 0,
      deviceIds: [],
      heldCount: 0,
      nextHeld: 0,
      lastMessage: null,
    });
  });
});

describe('plan 06 records', () => {
  it('a stored contact without updatedAt parses and reads as 0', async () => {
    const store = new MemoryStore();
    const stored = { ...newContact('bob') };
    expect('updatedAt' in stored).toBe(false);
    await store.batch([put(keys.contact('bob'), stored)]);
    const c = await readJson<ContactRecord>(store, keys.contact('bob'));
    expect(c).toEqual(stored);
    expect(c!.updatedAt ?? 0).toBe(0);
  });

  it('the awaiting-identity record round-trips', async () => {
    const store = new MemoryStore();
    const rec: AwaitingIdentityRecord = { v: 1, username: 'alice', deviceId: 3, token: 'tok' };
    expect(keys.awaitingIdentity).toBe('awaiting-identity');
    await store.batch([put(keys.awaitingIdentity, rec)]);
    expect(await readJson<AwaitingIdentityRecord>(store, keys.awaitingIdentity)).toEqual(rec);
  });

  it('the account record carries the optional backup and own-list fields', async () => {
    const store = new MemoryStore();
    const rec: AccountRecord = { ...account, backupKey: 'k', ownListVersion: 5, backupDirty: true };
    await store.batch([put(keys.account, rec)]);
    expect(await loadAccount(store)).toEqual(rec);
  });
});

describe('plan 07 records', () => {
  it('records stored without the new fields parse and keep their shape', async () => {
    const store = new MemoryStore();
    const contact = newContact('bob');
    const outbox: OutboxRecord = {
      v: 1, id: 'o1', at: 1, to: 'bob', legs: [{ target: 'bob', version: 1, envelopes: [], done: false }],
      attempts: 0, nextAttemptAt: 0, reason: null, staleStreak: 0,
    };
    await store.batch([put(keys.contact('bob'), contact), put(keys.outbox(1, 'o1'), outbox)]);
    const c = await readJson<ContactRecord>(store, keys.contact('bob'));
    expect(c).toEqual(contact);
    expect(c!.profileKey).toBeUndefined();
    expect(c!.verified ?? false).toBe(false);
    expect(c!.requestCount ?? 0).toBe(0);
    const o = await readJson<OutboxRecord>(store, keys.outbox(1, 'o1'));
    expect(o!.legs[0]!.route).toBeUndefined();
  });

  it('the new fields and states are typed and round-trip', async () => {
    const store = new MemoryStore();
    const states: ContactRecord['state'][] = ['trusted', 'changed', 'request', 'blocked'];
    expect(states).toHaveLength(4);
    const c: ContactRecord = { ...newContact('eve'), state: 'request', profileKey: 'pk', verified: true, verifiedKey: 'vk', requestCount: 2 };
    const o: OutboxRecord = {
      v: 1, id: 'o2', at: 1, to: 'eve', kind: 'contact_state',
      legs: [{ target: 'eve', version: 1, envelopes: [], done: false, route: 'sealed' }],
      attempts: 0, nextAttemptAt: 0, reason: null, staleStreak: 0,
    };
    const o2: OutboxRecord = { ...o, id: 'o3', kind: 'profile_key' };
    await store.batch([put(keys.contact('eve'), c), put(keys.outbox(1, 'o2'), o), put(keys.outbox(1, 'o3'), o2)]);
    expect(await readJson<ContactRecord>(store, keys.contact('eve'))).toEqual(c);
    expect(await readJson<OutboxRecord>(store, keys.outbox(1, 'o2'))).toEqual(o);
    const a: AccountRecord = { ...account, profileKey: 'k', deliveryTokenRegistered: true, rotationPending: false, profileKeyShared: true };
    expect(JSON.parse(JSON.stringify(a))).toEqual(a);
  });
});
