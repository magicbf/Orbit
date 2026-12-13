import {
  createInitiatorSession,
  equal,
  generateIdentityKeyPair,
  openSealedSender,
  randomBytes,
  sealSender,
  sessionEncrypt,
  toBase64Url,
  type Bytes,
} from '@orbit/crypto';
import { encodeContent } from '@orbit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { ensurePreKeys, storedIdentity } from '../src/prekeys';
import {
  keys,
  listJson,
  loadAccount,
  loadSessions,
  putSessions,
  requireSignedIn,
  newContact,
  put,
  readJson,
  type ContactRecord,
  type HeldRecord,
  type SignedPreKeyRecord,
} from '../src/state';
import type { ClientEvents, Message, StoreOp } from '../src/types';
import { newMessageId, padJson, RawPeer } from './helpers/raw-peer';
import { createWorld, knowName, receive, type TestClient, type World } from './helpers/world';

const DAY = 86_400_000;
const HOUR = 3_600_000;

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
}

async function signedUp(): Promise<TestClient> {
  const c = world.newClient();
  await world.signUp(c);
  return c;
}

let peerCount = 0;
/** A fresh valid lowercase username. */
function peerName(prefix = 'peer'): string {
  peerCount += 1;
  return `${prefix}_${peerCount}_${toBase64Url(randomBytes(6)).replace(/-/g, 'x').toLowerCase()}`.slice(0, 32);
}

interface Recorded {
  message: ClientEvents['message'][];
  identityChanged: ClientEvents['identityChanged'][];
  undecryptable: ClientEvents['undecryptable'][];
  clear(): void;
}

function listen(c: TestClient): Recorded {
  const r: Recorded = {
    message: [],
    identityChanged: [],
    undecryptable: [],
    clear() {
      r.message.length = 0;
      r.identityChanged.length = 0;
      r.undecryptable.length = 0;
    },
  };
  c.client.on('message', (e) => r.message.push(e));
  c.client.on('identityChanged', (e) => r.identityChanged.push(e));
  c.client.on('undecryptable', (e) => r.undecryptable.push(e));
  return r;
}

async function contactOf(c: TestClient, u: string): Promise<ContactRecord | undefined> {
  return readJson<ContactRecord>(c.store, keys.contact(u));
}

async function accountIdentity(c: TestClient): Promise<ReturnType<typeof generateIdentityKeyPair>> {
  return (await RawPeer.ownDevice(c.store, 1)).identity;
}

/**
 * What the send path (Task 11) does: encrypt with the current session to `peer` (a new initiator session from the
 * peer's own bundle when `initiate`, the old current kept as previous), store the sessions, seal the result.
 */
async function clientSend(c: TestClient, peer: RawPeer, text: string, o: { initiate?: boolean } = {}): Promise<Bytes> {
  const a = await requireSignedIn(c.store);
  const stored = await loadSessions(c.store, peer.username, peer.deviceId);
  let current = stored?.current;
  let previous = stored?.previous ?? [];
  if (o.initiate === true) {
    if (current !== undefined) previous = [current, ...previous];
    current = createInitiatorSession(storedIdentity(a.identityPrivateKey), peer.ownBundle());
  }
  if (current === undefined) throw new Error('no session');
  const content = encodeContent({ id: newMessageId(), t: 1, kind: 'text', body: text });
  const { session, type, body } = sessionEncrypt(current, content);
  await c.store.batch([putSessions(peer.username, peer.deviceId, { current: session, previous })]);
  return sealSender(peer.identity.signing.publicKey, { senderUsername: c.username, senderDeviceId: a.deviceId, type, body });
}

async function baseKeysOf(c: TestClient, u: string, deviceId = 1): Promise<{ current: Bytes; previous: Bytes[] }> {
  const s = await loadSessions(c.store, u, deviceId);
  if (s === undefined) throw new Error('no sessions');
  return { current: s.current.baseKey, previous: s.previous.map((p) => p.baseKey) };
}

const isKind = (op: StoreOp, type: 'put' | 'del', prefix: string): boolean => op.type === type && op.key.startsWith(prefix);

describe('receive', () => {
  let c: TestClient;
  let ev: Recorded;

  beforeAll(async () => {
    c = await signedUp();
    ev = listen(c);
  });

  it('first message from a stranger', async () => {
    ev.clear();
    const peer = new RawPeer(peerName());
    const bundle = await peer.bundleOf(c.store);
    const otpId = bundle.oneTimePreKeyId;
    if (otpId === undefined) throw new Error('bundle without one-time prekey');
    expect(await c.store.get(keys.oneTimePreKey(otpId))).toBeDefined();

    const { envelope, id } = peer.first(bundle, 'hello');
    expect(await receive(c, envelope)).toBe('stored');

    const msgs = await c.client.messages(peer.username);
    expect(msgs).toHaveLength(1);
    const m = msgs[0] as Message;
    expect(m).toMatchObject({ id, conversation: peer.username, direction: 'in', status: 'received', body: 'hello', at: c.clock.now() });
    expect(m.reason).toBeUndefined();
    expect(m.cursor).toBe(keys.message(peer.username, m.at, id).slice(keys.messagePrefix(peer.username).length));

    const contact = await contactOf(c, peer.username);
    expect(contact?.identityKey).toBe(toBase64Url(peer.identity.signing.publicKey));
    expect(contact?.state).toBe('trusted');
    expect(contact?.lastMessage).toEqual({ at: m.at, id });
    expect(await c.store.get(keys.oneTimePreKey(otpId))).toBeUndefined();
    expect(await c.store.get(keys.session(peer.username, 1))).toBeDefined();
    expect(await c.store.get(keys.seen(peer.username, id))).toBeDefined();

    expect(ev.message).toEqual([{ message: m }]);
    expect(ev.undecryptable).toEqual([]);
  });

  it('follow-up is type 1', async () => {
    const peer = new RawPeer(peerName());
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'one').envelope)).toBe('stored');
    const second = peer.next('two');
    const identity = await accountIdentity(c);
    expect(openSealedSender(identity, second.envelope).type).toBe(1);
    expect(await receive(c, second.envelope)).toBe('stored');
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['one', 'two']);
  });

  it('10 messages in order', async () => {
    await c.clock.advance(60_000);
    ev.clear();
    const peer = new RawPeer(peerName());
    const sent = [peer.first(await peer.bundleOf(c.store), 'm0')];
    for (let i = 1; i < 10; i++) sent.push(peer.next(`m${i}`));
    for (const s of sent) expect(await receive(c, s.envelope)).toBe('stored');

    const msgs = await c.client.messages(peer.username);
    expect(msgs.map((m) => m.body)).toEqual(sent.map((_, i) => `m${i}`));
    expect(msgs.map((m) => m.id)).toEqual(sent.map((s) => s.id));
    expect(ev.message.map((e) => e.message.body)).toEqual(sent.map((_, i) => `m${i}`));

    const convs = await c.client.conversations();
    expect(convs[0]?.username).toBe(peer.username);
    expect(convs[0]?.last).toEqual(msgs[9]);
    expect(convs[0]?.identity).toBe('trusted');
  });

  it('single batch', async () => {
    const peer = new RawPeer(peerName());
    const { envelope } = peer.first(await peer.bundleOf(c.store), 'atomic');
    const before = c.store.batches.length;
    expect(await receive(c, envelope)).toBe('stored');
    const batches = c.store.batches.slice(before);
    expect(batches).toHaveLength(1);
    const ops = batches[0] as StoreOp[];
    expect(ops.filter((op) => isKind(op, 'put', keys.sessionPrefix(peer.username)))).toHaveLength(1);
    expect(ops.filter((op) => isKind(op, 'put', keys.messagePrefix(peer.username)))).toHaveLength(1);
    expect(ops.filter((op) => isKind(op, 'put', `${keys.seenPrefix}${peer.username}/`))).toHaveLength(1);
    expect(ops.filter((op) => isKind(op, 'del', keys.oneTimePreKeyPrefix))).toHaveLength(1);
    expect(ops.filter((op) => isKind(op, 'put', keys.contact(peer.username)))).toHaveLength(1);
  });

  it('store failure before the batch', async () => {
    ev.clear();
    const peer = new RawPeer(peerName());
    const { envelope } = peer.first(await peer.bundleOf(c.store), 'retry me');
    await knowName(c, peer.username, false, peer.identity.signing.publicKey);
    const snapshot = await c.store.snapshot();
    c.store.failBatch((ops) => ops.some((op) => op.key.startsWith(keys.messagePrefix(peer.username))));

    await expect(receive(c, envelope)).rejects.toThrow('crash');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect(ev.message).toEqual([]);
    expect(ev.undecryptable).toEqual([]);

    expect(await receive(c, envelope)).toBe('stored');
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['retry me']);
    expect(ev.message).toHaveLength(1);
  });

  it('replay', async () => {
    ev.clear();
    const peer = new RawPeer(peerName());
    const first = peer.first(await peer.bundleOf(c.store), 'once');
    expect(await receive(c, first.envelope)).toBe('stored');
    expect(await receive(c, first.envelope)).toBe('duplicate');
    const second = peer.next('twice');
    expect(await receive(c, second.envelope)).toBe('stored');
    const before = await c.store.snapshot();
    expect(await receive(c, second.envelope)).toBe('duplicate');
    expect(await c.store.snapshot()).toEqual(before);
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['once', 'twice']);
    expect(ev.message).toHaveLength(2);
    expect(ev.undecryptable).toEqual([]);
  });

  it('same message id in a new envelope', async () => {
    ev.clear();
    const peer = new RawPeer(peerName());
    const first = peer.first(await peer.bundleOf(c.store), 'original');
    expect(await receive(c, first.envelope)).toBe('stored');
    const sessionBefore = await c.store.get(keys.session(peer.username, 1));
    const again = peer.next('copy', { id: first.id });
    expect(await receive(c, again.envelope)).toBe('duplicate');
    // The ratchet advanced, so the session is written; nothing else is.
    expect(await c.store.get(keys.session(peer.username, 1))).not.toBe(sessionBefore);
    const msgs = await c.client.messages(peer.username);
    expect(msgs.map((m) => m.body)).toEqual(['original']);
    expect(ev.message).toHaveLength(1);
    // The session kept up: the next message still decrypts.
    expect(await receive(c, peer.next('after').envelope)).toBe('stored');
  });

  it('garbage', async () => {
    const identity = await accountIdentity(c);
    const cases: { name: string; reason: 'unreadable' | 'unsupported'; envelope: () => Promise<Uint8Array> }[] = [
      { name: 'random bytes', reason: 'unreadable', envelope: async () => randomBytes(200) },
      {
        name: 'sealed for another identity',
        reason: 'unreadable',
        envelope: async () => {
          const other = generateIdentityKeyPair();
          return sealSender(other.signing.publicKey, { senderUsername: peerName(), senderDeviceId: 1, type: 1, body: randomBytes(80) });
        },
      },
      {
        name: 'truncated envelope',
        reason: 'unreadable',
        envelope: async () => {
          const peer = new RawPeer(peerName());
          const { envelope } = peer.first(await peer.bundleOf(c.store), 'cut');
          return envelope.slice(0, envelope.length - 10);
        },
      },
      {
        name: 'type 1 from an unknown device',
        reason: 'unreadable',
        envelope: async () => {
          const peer = new RawPeer(peerName(), 7);
          peer.first(await peer.bundleOf(c.store), 'never delivered');
          return peer.next('orphan').envelope;
        },
      },
      {
        name: 'type 3',
        reason: 'unreadable',
        envelope: async () => {
          const peer = new RawPeer(peerName());
          const content = encodeContent({ id: newMessageId(), t: 1, kind: 'text', body: 'group?' });
          return peer.raw(content, { bundle: await peer.bundleOf(c.store), sealedType: 3 });
        },
      },
      {
        name: 'content v 2',
        reason: 'unsupported',
        envelope: async () => {
          const peer = new RawPeer(peerName());
          const content = padJson({ v: 2, id: newMessageId(), t: 1, kind: 'text', body: 'future' });
          return peer.raw(content, { bundle: await peer.bundleOf(c.store) });
        },
      },
      {
        name: "content kind 'image'",
        reason: 'unsupported',
        envelope: async () => {
          const peer = new RawPeer(peerName());
          const content = padJson({ v: 1, id: newMessageId(), t: 1, kind: 'image', body: 'pixels' });
          return peer.raw(content, { bundle: await peer.bundleOf(c.store) });
        },
      },
      {
        name: 'invalid sender username',
        reason: 'unreadable',
        envelope: async () => {
          const peer = new RawPeer(peerName());
          return peer.first(await peer.bundleOf(c.store), 'hi', { senderUsername: 'Bob!' }).envelope;
        },
      },
    ];
    for (const k of cases) {
      const envelope = await k.envelope();
      if (k.name === 'type 3') expect(openSealedSender(identity, envelope).type).toBe(3);
      ev.clear();
      const snapshot = await c.store.snapshot();
      const batches = c.store.batches.length;
      expect(await receive(c, envelope, { stranger: true }), k.name).toBe('dropped');
      expect(ev.undecryptable, k.name).toEqual([{ reason: k.reason }]);
      expect(ev.message, k.name).toEqual([]);
      expect(ev.identityChanged, k.name).toEqual([]);
      expect(await c.store.snapshot(), k.name).toEqual(snapshot);
      expect(c.store.batches.length, k.name).toBe(batches);
    }
  });

  it('sender name case', async () => {
    const lower = peerName();
    const peer = new RawPeer(lower);
    const claimed = lower.toUpperCase();
    const { envelope } = peer.first(await peer.bundleOf(c.store), 'shout', { senderUsername: claimed });
    expect(await receive(c, envelope)).toBe('stored');
    expect((await c.client.messages(lower)).map((m) => m.body)).toEqual(['shout']);
    expect((await c.client.messages(claimed)).map((m) => m.body)).toEqual(['shout']);
    expect(await contactOf(c, lower)).toBeDefined();
    expect(await c.store.get(keys.contact(claimed))).toBeUndefined();
    expect(await c.store.get(keys.session(lower, 1))).toBeDefined();
    // The next message, claimed in lowercase, continues the same session.
    expect(await receive(c, peer.next('quiet').envelope)).toBe('stored');
    expect((await c.client.messages(lower)).map((m) => m.body)).toEqual(['shout', 'quiet']);
  });

  it('own sync copy', async () => {
    ev.clear();
    const bob = peerName('bob');
    const pin = toBase64Url(generateIdentityKeyPair().signing.publicKey);
    await c.store.batch([put(keys.contact(bob), { ...newContact(bob), identityKey: pin } satisfies ContactRecord)]);

    const own = await RawPeer.ownDevice(c.store, 2);
    const copy = own.first(await own.bundleOf(c.store), 'sent from my phone', { syncTo: bob });
    expect(await receive(c, copy.envelope)).toBe('stored');
    const msgs = await c.client.messages(bob);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ id: copy.id, conversation: bob, direction: 'out', status: 'sent', body: 'sent from my phone' });
    expect(ev.message).toEqual([{ message: msgs[0] }]);
    const contact = await contactOf(c, bob);
    expect(contact?.identityKey).toBe(pin);
    expect(contact?.state).toBe('trusted');
    expect(contact?.lastMessage).toEqual({ at: msgs[0]?.at, id: copy.id });
    expect(await c.store.get(keys.contact(c.username))).toBeUndefined();
    expect(await c.store.get(keys.session(c.username, 2))).toBeDefined();
    expect((await c.client.messages(c.username))).toEqual([]);

    // Without syncTo: dropped.
    ev.clear();
    let snapshot = await c.store.snapshot();
    expect(await receive(c, own.next('no target').envelope)).toBe('dropped');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect(ev.undecryptable).toEqual([{ reason: 'unsupported' }]);
    expect(ev.message).toEqual([]);

    // Another identity claiming the account's username: dropped.
    ev.clear();
    const forger = new RawPeer(c.username, 3);
    const forged = forger.first(await forger.bundleOf(c.store), 'forged', { syncTo: bob });
    snapshot = await c.store.snapshot();
    expect(await receive(c, forged.envelope)).toBe('dropped');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect(ev.undecryptable).toEqual([{ reason: 'unreadable' }]);
    expect(ev.message).toEqual([]);

    // A copy that claims to come from this very device: dropped.
    ev.clear();
    const self = await RawPeer.ownDevice(c.store, (await requireSignedIn(c.store)).deviceId);
    const looped = self.first(await self.bundleOf(c.store), 'loop', { syncTo: bob });
    snapshot = await c.store.snapshot();
    expect(await receive(c, looped.envelope)).toBe('dropped');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect(ev.undecryptable).toEqual([{ reason: 'unreadable' }]);
    expect((await c.client.messages(bob)).map((m) => m.body)).toEqual(['sent from my phone']);
  });

  it('backup_key from an own device is kept silently; from anyone else it is dropped', async () => {
    // A listed own device (a real second login): its id is on the signed own list.
    const second = await world.addDevice(c);
    const own = await RawPeer.ownDevice(c.store, (await loadAccount(second.store))!.deviceId!);
    const key = toBase64Url(randomBytes(32));
    const id = newMessageId();
    ev.clear();
    const before = (await loadAccount(c.store))!;
    const first = own.raw(encodeContent({ id, t: 1, kind: 'backup_key', key }), { bundle: await own.bundleOf(c.store) });
    expect(await receive(c, first)).toBe('stored');
    const after = (await loadAccount(c.store))!;
    expect(after).toMatchObject({ backupKey: key, backupDirty: true });
    expect(after.backupKeyOutdated).toBeUndefined();
    expect(after.identityPrivateKey).toBe(before.identityPrivateKey);
    expect(ev.message).toEqual([]);
    expect(ev.undecryptable).toEqual([]);
    expect(await c.client.conversations()).toEqual((await c.client.conversations()).filter((x) => x.username !== c.username));
    expect(await c.client.messages(c.username)).toEqual([]);
    expect(await c.store.get(keys.contact(c.username))).toBeUndefined();

    // Another account's backup_key (even under this account's name, with another identity) changes nothing.
    ev.clear();
    const stranger = new RawPeer(peerName());
    const snapshot = await c.store.snapshot();
    const foreign = stranger.raw(encodeContent({ id: newMessageId(), t: 1, kind: 'backup_key', key: toBase64Url(randomBytes(32)) }), {
      bundle: await stranger.bundleOf(c.store),
    });
    expect(await receive(c, foreign, { stranger: true })).toBe('dropped');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect(ev.undecryptable).toEqual([{ reason: 'unsupported' }]);
    // A device that holds the identity but is not on the own list is dropped as well.
    const unlisted = await RawPeer.ownDevice(c.store, 9);
    const dropped = unlisted.raw(encodeContent({ id: newMessageId(), t: 1, kind: 'backup_key', key: toBase64Url(randomBytes(32)) }), {
      bundle: await unlisted.bundleOf(c.store),
    });
    expect(await receive(c, dropped)).toBe('dropped');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect(ev.undecryptable).toEqual([{ reason: 'unsupported' }, { reason: 'unsupported' }]);
    ev.clear();
    const forger = new RawPeer(c.username, 7);
    const forged = forger.raw(encodeContent({ id: newMessageId(), t: 1, kind: 'backup_key', key: toBase64Url(randomBytes(32)) }), {
      bundle: await forger.bundleOf(c.store),
    });
    expect(await receive(c, forged)).toBe('dropped');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect((await loadAccount(c.store))!.backupKey).toBe(key);
  });

  it('profile_key from an own device replaces the account key only when that device is listed', async () => {
    const before = (await loadAccount(c.store))!;
    // A device that holds the identity but is not on the own list changes nothing.
    const unlisted = await RawPeer.ownDevice(c.store, 9);
    ev.clear();
    const dropped = unlisted.raw(encodeContent({ id: newMessageId(), t: 1, kind: 'profile_key', key: toBase64Url(randomBytes(32)) }), {
      bundle: await unlisted.bundleOf(c.store),
    });
    const snapshot = await c.store.snapshot();
    expect(await receive(c, dropped)).toBe('dropped');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect(ev.undecryptable).toEqual([{ reason: 'unsupported' }]);
    expect((await loadAccount(c.store))!.profileKey).toBe(before.profileKey);

    const second = await world.addDevice(c);
    const own = await RawPeer.ownDevice(c.store, (await loadAccount(second.store))!.deviceId!);
    const key = toBase64Url(randomBytes(32));
    const listed = own.raw(encodeContent({ id: newMessageId(), t: 1, kind: 'profile_key', key }), { bundle: await own.bundleOf(c.store) });
    expect(await receive(c, listed)).toBe('stored');
    expect(await loadAccount(c.store)).toMatchObject({ profileKey: key, deliveryTokenRegistered: true, profileKeyShared: true });
  });

  it('identity change is held', async () => {
    const peer = new RawPeer(peerName());
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'genuine').envelope)).toBe('stored');
    const pinned = toBase64Url(peer.identity.signing.publicKey);
    ev.clear();

    const impostor = new RawPeer(peer.username);
    const bundle = await impostor.bundleOf(c.store);
    const otpId = bundle.oneTimePreKeyId;
    if (otpId === undefined) throw new Error('bundle without one-time prekey');
    const first = impostor.first(bundle, 'it is me, really');
    expect(await receive(c, first.envelope)).toBe('held');
    expect(ev.identityChanged).toEqual([{ username: peer.username }]);
    const held = await readJson<HeldRecord>(c.store, keys.held(peer.username, 0));
    expect(held?.envelope).toBe(toBase64Url(first.envelope));
    expect(held?.at).toBe(c.clock.now());
    expect(await c.store.get(keys.oneTimePreKey(otpId))).toBeDefined();
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['genuine']);
    let contact = await contactOf(c, peer.username);
    expect(contact).toMatchObject({ identityKey: pinned, state: 'changed', changedKey: toBase64Url(impostor.identity.signing.publicKey), heldCount: 1 });
    expect((await c.client.conversations()).find((x) => x.username === peer.username)?.identity).toBe('changed');

    // A redelivery of the held envelope (a crash before the ack) does not spend another slot.
    const batches = c.store.batches.length;
    expect(await receive(c, first.envelope)).toBe('held');
    // Replaying the held record while the key is still not accepted keeps that record.
    expect(await receive(c, first.envelope, { heldKey: keys.held(peer.username, 0) })).toBe('held');
    expect(c.store.batches.length).toBe(batches);
    expect(await c.store.list(keys.heldPrefix(peer.username))).toHaveLength(1);
    expect((await contactOf(c, peer.username))?.heldCount).toBe(1);
    expect(ev.identityChanged).toHaveLength(1);

    for (let i = 0; i < 9; i++) {
      expect(await receive(c, impostor.first(await impostor.bundleOf(c.store), `again ${i}`).envelope)).toBe('held');
    }
    const snapshot = await c.store.snapshot();
    expect(await receive(c, impostor.first(await impostor.bundleOf(c.store), 'eleventh').envelope)).toBe('dropped');
    expect(await c.store.snapshot()).toEqual(snapshot);
    expect(ev.identityChanged).toHaveLength(1);
    expect(ev.message).toEqual([]);
    expect(await c.store.list(keys.heldPrefix(peer.username))).toHaveLength(10);
    contact = await contactOf(c, peer.username);
    expect(contact?.heldCount).toBe(10);
    expect(contact?.identityKey).toBe(pinned);
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['genuine']);

    // The pinned key still gets through while the change is pending.
    expect(await receive(c, peer.next('still me').envelope)).toBe('stored');
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['genuine', 'still me']);
    expect(ev.identityChanged).toHaveLength(1);
  });

  it('heldKey: stored', async () => {
    const peer = new RawPeer(peerName());
    const env = peer.first(await peer.bundleOf(c.store), 'kept').envelope;
    const heldKey = keys.held(peer.username, 0);
    await c.store.batch([
      put(keys.contact(peer.username), { ...newContact(peer.username), identityKey: toBase64Url(peer.identity.signing.publicKey), heldCount: 1, nextHeld: 1 } satisfies ContactRecord),
      put(heldKey, { envelope: toBase64Url(env), at: c.clock.now() } satisfies HeldRecord),
    ]);
    const before = c.store.batches.length;
    expect(await receive(c, env, { heldKey })).toBe('stored');
    expect(c.store.batches.slice(before)).toHaveLength(1);
    const ops = c.store.batches.at(-1) ?? [];
    expect(ops.some((op) => op.type === 'del' && op.key === heldKey)).toBe(true);
    expect(ops.filter((op) => op.key === keys.contact(peer.username))).toHaveLength(1);
    expect(await c.store.get(heldKey)).toBeUndefined();
    const contact = await contactOf(c, peer.username);
    expect(contact?.heldCount).toBe(0);
    expect(contact?.identityKey).toBe(toBase64Url(peer.identity.signing.publicKey));
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['kept']);
  });

  it('heldKey: duplicate', async () => {
    const peer = new RawPeer(peerName());
    const env = peer.first(await peer.bundleOf(c.store), 'already here').envelope;
    expect(await receive(c, env)).toBe('stored');
    const heldKey = keys.held(peer.username, 0);
    const contact = await contactOf(c, peer.username);
    if (contact === undefined) throw new Error('no contact');
    await c.store.batch([
      put(keys.contact(peer.username), { ...contact, heldCount: 1, nextHeld: 1 } satisfies ContactRecord),
      put(heldKey, { envelope: toBase64Url(env), at: c.clock.now() } satisfies HeldRecord),
    ]);
    const before = c.store.batches.length;
    expect(await receive(c, env, { heldKey })).toBe('duplicate');
    expect(c.store.batches.slice(before)).toHaveLength(1);
    expect(await c.store.get(heldKey)).toBeUndefined();
    expect((await contactOf(c, peer.username))?.heldCount).toBe(0);
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['already here']);
  });

  it('heldKey: dropped', async () => {
    ev.clear();
    const u = peerName();
    const env = randomBytes(200);
    const heldKey = keys.held(u, 3);
    await c.store.batch([
      put(keys.contact(u), { ...newContact(u), heldCount: 1, nextHeld: 4 } satisfies ContactRecord),
      put(heldKey, { envelope: toBase64Url(env), at: c.clock.now() } satisfies HeldRecord),
    ]);
    const before = c.store.batches.length;
    expect(await receive(c, env, { heldKey })).toBe('dropped');
    const batches = c.store.batches.slice(before);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map((op) => `${op.type} ${op.key}`).sort()).toEqual([`del ${heldKey}`, `put ${keys.contact(u)}`]);
    expect(await c.store.get(heldKey)).toBeUndefined();
    expect(await contactOf(c, u)).toMatchObject({ heldCount: 0, nextHeld: 4 });
    expect(ev.undecryptable).toEqual([{ reason: 'unreadable' }]);
  });

  it('crash after the batch', async () => {
    ev.clear();
    const peer = new RawPeer(peerName());
    const { envelope } = peer.first(await peer.bundleOf(c.store), 'written, not acknowledged');
    c.store.failAfterBatch((ops) => ops.some((op) => op.key.startsWith(keys.messagePrefix(peer.username))));
    await expect(receive(c, envelope)).rejects.toThrow('crash');
    expect(ev.message).toEqual([]);
    // The redelivery after the restart.
    expect(await receive(c, envelope)).toBe('duplicate');
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['written, not acknowledged']);
    expect(ev.undecryptable).toEqual([]);
  });

  it('simultaneous initiation', async () => {
    const peer = new RawPeer(peerName());
    const identity = await accountIdentity(c);
    // Both sides start a session at once: the client from the peer's bundle, the peer from the client's.
    const toPeer = await clientSend(c, peer, 'from client', { initiate: true });
    const clientBase = (await baseKeysOf(c, peer.username)).current;
    const fromPeer = peer.first(await peer.bundleOf(c.store), 'from peer');
    expect(await receive(c, fromPeer.envelope)).toBe('stored');
    expect(peer.receive(toPeer)).toMatchObject({ type: 2, content: { body: 'from client' } });
    // The client's own session is kept, the peer's new one is current.
    let bases = await baseKeysOf(c, peer.username);
    expect(equal(bases.previous[0] ?? new Uint8Array(), clientBase)).toBe(true);

    // Each side follows up on its newest session; the two are different sessions.
    const clientFollow = await clientSend(c, peer, 'client again');
    const peerFollow = peer.next('peer again');
    expect(openSealedSender(identity, peerFollow.envelope).type).toBe(1);
    expect(await receive(c, peerFollow.envelope)).toBe('stored');
    expect(peer.receive(clientFollow)).toMatchObject({ type: 1, content: { body: 'client again' } });
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['from peer', 'peer again']);
    // The session the peer used was promoted.
    bases = await baseKeysOf(c, peer.username);
    expect(equal(bases.current, clientBase)).toBe(true);

    // Both directions keep working.
    expect(peer.receive(await clientSend(c, peer, 'third'))).toMatchObject({ type: 1, content: { body: 'third' } });
    expect(await receive(c, peer.next('fourth').envelope)).toBe('stored');
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['from peer', 'peer again', 'fourth']);
  });

  it('a retained session is promoted', async () => {
    const peer = new RawPeer(peerName());
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'a').envelope)).toBe('stored');
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'b').envelope)).toBe('stored');
    const [newer, older] = peer.sessions;
    if (newer === undefined || older === undefined) throw new Error('two sessions expected');
    let bases = await baseKeysOf(c, peer.username);
    expect(equal(bases.current, newer.baseKey)).toBe(true);
    expect(bases.previous.map((b) => toBase64Url(b))).toEqual([toBase64Url(older.baseKey)]);

    const before = c.store.batches.length;
    expect(await receive(c, peer.next('on the older one', { session: 1 }).envelope)).toBe('stored');
    expect(c.store.batches.slice(before)).toHaveLength(1);
    bases = await baseKeysOf(c, peer.username);
    expect(equal(bases.current, older.baseKey)).toBe(true);
    expect(bases.previous.map((b) => toBase64Url(b))).toEqual([toBase64Url(newer.baseKey)]);
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['a', 'b', 'on the older one']);
  });

  it('at most two previous sessions are kept', async () => {
    ev.clear();
    const peer = new RawPeer(peerName());
    for (const t of ['s1', 's2', 's3', 's4']) {
      expect(await receive(c, peer.first(await peer.bundleOf(c.store), t).envelope)).toBe('stored');
    }
    const [s4, s3, s2, s1] = peer.sessions.map((s) => toBase64Url(s.baseKey));
    const bases = await baseKeysOf(c, peer.username);
    expect(toBase64Url(bases.current)).toBe(s4);
    expect(bases.previous.map((b) => toBase64Url(b))).toEqual([s3, s2]);
    expect(s1).toBeDefined();

    expect(await receive(c, peer.next('on the oldest', { session: 3 }).envelope)).toBe('dropped');
    expect(ev.undecryptable).toEqual([{ reason: 'unreadable' }]);
    expect(await receive(c, peer.next('on the third newest', { session: 2 }).envelope)).toBe('stored');
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['s1', 's2', 's3', 's4', 'on the third newest']);
  });

  it('duplicate id on a new base key', async () => {
    const peer = new RawPeer(peerName());
    const first = peer.first(await peer.bundleOf(c.store), 'original');
    expect(await receive(c, first.envelope)).toBe('stored');
    const oldBase = (await baseKeysOf(c, peer.username)).current;

    const bundle = await peer.bundleOf(c.store);
    const otpId = bundle.oneTimePreKeyId;
    if (otpId === undefined) throw new Error('bundle without one-time prekey');
    const again = peer.first(bundle, 'original, resent', { id: first.id });
    expect(await receive(c, again.envelope)).toBe('duplicate');
    const bases = await baseKeysOf(c, peer.username);
    expect(equal(bases.current, peer.sessions[0]?.baseKey ?? new Uint8Array())).toBe(true);
    expect(equal(bases.previous[0] ?? new Uint8Array(), oldBase)).toBe(true);
    expect(await c.store.get(keys.oneTimePreKey(otpId))).toBeUndefined();
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['original']);

    expect(await receive(c, peer.next('on the new session').envelope)).toBe('stored');
    expect((await c.client.messages(peer.username)).map((m) => m.body)).toEqual(['original', 'on the new session']);
  });

  it('history', async () => {
    // Messages received within one clock tick get strictly increasing times per conversation; move past them.
    await c.clock.advance(60_000);
    const peer = new RawPeer(peerName());
    const sent = [peer.first(await peer.bundleOf(c.store), 'h0')];
    for (let i = 1; i < 5; i++) sent.push(peer.next(`h${i}`));
    for (const s of sent) expect(await receive(c, s.envelope)).toBe('stored');

    const all = await c.client.messages(peer.username);
    expect(all.map((m) => m.body)).toEqual(['h0', 'h1', 'h2', 'h3', 'h4']);
    const page1 = await c.client.messages(peer.username, { limit: 2 });
    expect(page1.map((m) => m.body)).toEqual(['h3', 'h4']);
    const page2 = await c.client.messages(peer.username, { limit: 2, before: page1[0]?.cursor ?? '' });
    expect(page2.map((m) => m.body)).toEqual(['h1', 'h2']);
    const page3 = await c.client.messages(peer.username, { limit: 2, before: page2[0]?.cursor ?? '' });
    expect(page3.map((m) => m.body)).toEqual(['h0']);
    expect(await c.client.messages(peer.username, { before: page3[0]?.cursor ?? '' })).toEqual([]);

    expect(await c.client.messages(peer.username.toUpperCase())).toEqual(all);
    await rejectsWith(c.client.messages('Bob!'), 'invalid_request');
    await rejectsWith(c.client.messages(peer.username, { limit: 0 }), 'invalid_request');
    await rejectsWith(c.client.messages(peer.username, { limit: 501 }), 'invalid_request');
    expect(await c.client.messages(peer.username, { limit: 500 })).toEqual(all);
    expect(await c.client.messages(peerName('nobody'))).toEqual([]);

    const convs = await c.client.conversations();
    expect(convs[0]?.username).toBe(peer.username);
    expect(convs[0]?.last?.body).toBe('h4');
    const ats = convs.map((x) => x.last?.at ?? 0);
    expect([...ats].sort((a, b) => b - a)).toEqual(ats);
  });
});

describe('receive over time', () => {
  it('old signed prekey', async () => {
    const c = await signedUp();
    const ev = listen(c);
    const early = new RawPeer(peerName());
    const late = new RawPeer(peerName());
    const earlyBundle = await early.bundleOf(c.store);
    const lateBundle = await late.bundleOf(c.store, { otpId: null });
    const oldId = earlyBundle.signedPreKeyId;

    await c.clock.advance(8 * DAY);
    await c.core.queue.run(() => ensurePreKeys(c.core));
    const signed = (await listJson<SignedPreKeyRecord>(c.store, keys.signedPreKeyPrefix)).map((e) => e.value);
    expect(signed.map((k) => k.id)).toEqual([oldId, oldId + 1]);
    expect(signed[0]?.retiredAt).not.toBeNull();

    expect(await receive(c, early.first(earlyBundle, 'before rotation').envelope)).toBe('stored');
    expect((await c.client.messages(early.username)).map((m) => m.body)).toEqual(['before rotation']);

    await c.clock.advance(32 * DAY);
    await c.core.queue.run(() => ensurePreKeys(c.core));
    expect(await c.store.get(keys.signedPreKey(oldId))).toBeUndefined();
    ev.clear();
    expect(await receive(c, late.first(lateBundle, 'too late').envelope)).toBe('dropped');
    expect(ev.undecryptable).toEqual([{ reason: 'unreadable' }]);
    expect(await c.client.messages(late.username)).toEqual([]);
  });

  it('seen markers are pruned', async () => {
    const c = await signedUp();
    const a = new RawPeer(peerName());
    const first = a.first(await a.bundleOf(c.store), 'old');
    expect(await receive(c, first.envelope)).toBe('stored');
    const oldSeen = keys.seen(a.username, first.id);
    expect(await c.store.get(oldSeen)).toBeDefined();

    // Not yet expired: kept.
    await c.clock.advance(30 * DAY);
    const mid = a.next('thirty days');
    expect(await receive(c, mid.envelope)).toBe('stored');
    expect(await c.store.get(oldSeen)).toBeDefined();

    await c.clock.advance(HOUR + 1);
    const b = new RawPeer(peerName());
    const fresh = b.first(await b.bundleOf(c.store), 'new');
    const before = c.store.batches.length;
    expect(await receive(c, fresh.envelope)).toBe('stored');
    expect(c.store.batches.slice(before)).toHaveLength(1);
    expect(c.store.batches.at(-1)?.some((op) => op.type === 'del' && op.key === oldSeen)).toBe(true);
    expect(await c.store.get(oldSeen)).toBeUndefined();
    expect(await c.store.get(keys.seen(a.username, mid.id))).toBeDefined();
    expect(await c.store.get(keys.seen(b.username, fresh.id))).toBeDefined();
    // The messages themselves stay.
    expect((await c.client.messages(a.username)).map((m) => m.body)).toEqual(['old', 'thirty days']);
  });

  it('rejects when signed out', async () => {
    const c = world.newClient();
    await rejectsWith(receive(c, randomBytes(200)), 'not_signed_in');
    expect(await loadAccount(c.store)).toBeUndefined();
  });
});
