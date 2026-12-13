import { randomBytes } from 'node:crypto';
import { generateIdentityKeyPair, generateSignedPreKey, signDeviceList, toBase64Url, type IdentityKeyPair } from '@orbit/crypto';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { verifyPinnedBundle } from '../src/identity';
import { storedIdentity } from '../src/prekeys';
import { keys, listJson, loadAccount, loadSessions, newContact, put, readJson, type ContactRecord, type MessageRecord, type OutboxRecord } from '../src/state';
import type { ClientEvents, StoreOp } from '../src/types';
import type { LogEntry } from './helpers/controlled-transport';
import { RawPeer } from './helpers/raw-peer';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
const started: TestClient[] = [];
const recorders: Recorded[] = [];

beforeAll(async () => {
  const base = testConfig();
  const unlimited = 1_000_000;
  world = await createWorld({
    limits: {
      ...base.limits,
      signupPerHour: unlimited,
      sendsPerAccountPerMinute: unlimited,
      sendRecipientsPerAccountPerHour: unlimited,
      sendTargetsPerAccountPerDay: unlimited,
      linkPerAccountPerHour: unlimited,
      deliveryTokenPerAccountPerHour: unlimited,
      sealedSendsPerIpPerHour: unlimited,
      sealedBundlesPerIpPerHour: unlimited,
      sealedSendsPerRecipientPerHour: unlimited,
      bundlesPerAccountPerHour: unlimited,
      bundleTargetsPerAccountPerHour: unlimited,
      bundlesPerIpPerHour: unlimited,
    },
  });
});

afterEach(async () => {
  for (const c of started.splice(0)) await c.client.stop();
  for (const r of recorders.splice(0)) expect(r.undecryptable).toEqual([]);
});

afterAll(async () => {
  await world.close();
});

interface Recorded {
  states: ClientEvents['connection']['state'][];
  message: ClientEvents['message'][];
  sent: ClientEvents['sent'][];
  undecryptable: ClientEvents['undecryptable'][];
  identityChanged: ClientEvents['identityChanged'][];
}

function listen(c: TestClient): Recorded {
  const r: Recorded = { states: [], message: [], sent: [], undecryptable: [], identityChanged: [] };
  c.client.on('connection', (e) => r.states.push(e.state));
  c.client.on('message', (e) => r.message.push(e));
  c.client.on('sent', (e) => r.sent.push(e));
  c.client.on('undecryptable', (e) => r.undecryptable.push(e));
  c.client.on('identityChanged', (e) => r.identityChanged.push(e));
  recorders.push(r);
  return r;
}

async function start(c: TestClient, r: Recorded): Promise<void> {
  started.push(c);
  await c.client.start();
  await expect.poll(() => r.states.at(-1), WAIT).toBe('online');
}

async function signedUp(name: string): Promise<TestClient> {
  const c = world.newClient(name);
  await world.signUp(c);
  return c;
}

interface Pair {
  a: TestClient;
  b: TestClient;
  ra: Recorded;
  rb: Recorded;
}

async function pair(): Promise<Pair> {
  const a = await signedUp('a');
  const b = await signedUp('b');
  const ra = listen(a);
  const rb = listen(b);
  await start(a, ra);
  await start(b, rb);
  return { a, b, ra, rb };
}

/** Lets real I/O run for `ms` of wall time (for negative assertions only). */
function settle(ms = 200): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OrbitError);
  expect((err as OrbitError).code).toBe(code);
}

const isPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/messages/${to}`;
const isBundle = (of: string) => (r: { method: string; path: string }) => r.method === 'GET' && r.path === `/v1/bundles/${of}`;

function posts(c: TestClient, to: string, from = 0): LogEntry[] {
  return c.transport.log.slice(from).filter(isPost(to));
}

async function bodies(c: TestClient, conversation: string): Promise<string[]> {
  return (await c.client.messages(conversation, { limit: 500 })).map((m) => m.body);
}

async function messageOf(c: TestClient, conversation: string, id: string) {
  return (await c.client.messages(conversation, { limit: 500 })).find((m) => m.id === id);
}

async function outbox(c: TestClient): Promise<OutboxRecord[]> {
  return (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value);
}

async function contactOf(c: TestClient, username: string): Promise<ContactRecord | undefined> {
  return readJson<ContactRecord>(c.store, keys.contact(username));
}

/** The account identity public key of `c`, as pinned. */
async function keyOf(c: TestClient): Promise<string> {
  const a = await loadAccount(c.store);
  if (a === undefined) throw new Error('no account');
  return toBase64Url(storedIdentity(a.identityPrivateKey).signing.publicKey);
}

const peerKey = (p: RawPeer): string => toBase64Url(p.identity.signing.publicKey);

async function heldOf(c: TestClient, username: string): Promise<number> {
  return (await c.client.identity.status(username)).held;
}

/** A bundle body under `forger` for `username`, signed and well formed, so only the identity key is wrong. */
function forgedBundle(forger: IdentityKeyPair, username: string, deviceId: number): unknown {
  const spk = generateSignedPreKey(forger, 7, 0);
  const list = signDeviceList(forger, { username, version: 1, deviceIds: [deviceId] });
  return {
    identityKey: toBase64Url(forger.signing.publicKey),
    deviceList: { username, version: 1, deviceIds: [deviceId], signature: toBase64Url(list.signature) },
    devices: [{ deviceId, signedPreKey: { id: 7, publicKey: toBase64Url(spk.keyPair.publicKey), signature: toBase64Url(spk.signature) } }],
  };
}

/**
 * An impostor claiming B's name writes to A first (A pins the impostor's key), then A sends to the real B: the real
 * bundle's key differs, so the message waits with `identity_changed`.
 */
async function changedBySend(): Promise<Pair & { impostor: RawPeer; id: string; log: number }> {
  const p = await pair();
  const { a, b } = p;
  const impostor = new RawPeer(b.username);
  await world.rawSend(b, impostor, a, 'from the impostor');
  await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['from the impostor']);
  const log = a.transport.log.length;
  const { id } = await a.client.send(b.username, 'for real b');
  await expect.poll(async () => (await messageOf(a, b.username, id))?.reason, WAIT).toBe('identity_changed');
  return { ...p, impostor, id, log };
}

const delsKey = (ops: StoreOp[], key: string): boolean => ops.some((o) => o.type === 'del' && o.key === key);

describe('identity', () => {
  it('status', async () => {
    const { a, b, ra } = await pair();
    expect(await a.client.identity.status(b.username)).toEqual({ state: 'unpinned', held: 0, verified: false, wasVerified: false });
    await a.client.send(b.username, 'hi');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['hi']);
    const bKey = await keyOf(b);
    expect(await a.client.identity.status(b.username)).toEqual({ state: 'trusted', identityKey: bKey, held: 0, verified: false, wasVerified: false });
    // The name is normalised like `send` does.
    expect(await a.client.identity.status(b.username.toUpperCase())).toEqual({ state: 'trusted', identityKey: bKey, held: 0, verified: false, wasVerified: false });

    const impostor = new RawPeer(b.username);
    await world.rawSend(b, impostor, a, 'not really b');
    await expect.poll(() => heldOf(a, b.username), WAIT).toBe(1);
    expect(await a.client.identity.status(b.username)).toEqual({
      state: 'changed',
      identityKey: bKey,
      newIdentityKey: peerKey(impostor),
      held: 1, verified: false, wasVerified: false,
    });
    expect(ra.identityChanged).toEqual([{ username: b.username }]);
    await rejectsWith(a.client.identity.status('not a name!'), 'invalid_request');
  });

  it('status reports a request and a blocked name as such, with the pin when there is one', async () => {
    const { a } = await pair();
    const k = toBase64Url(randomBytes(32));
    await a.store.batch([
      put(keys.contact('req_one'), { ...newContact('req_one'), state: 'request', identityKey: k, requestCount: 1 }),
      put(keys.contact('blk_one'), { ...newContact('blk_one'), state: 'blocked', identityKey: k }),
      put(keys.contact('blk_pinless'), { ...newContact('blk_pinless'), state: 'blocked' }),
    ]);
    expect(await a.client.identity.status('req_one')).toEqual({ state: 'request', identityKey: k, held: 0, verified: false, wasVerified: false });
    expect(await a.client.identity.status('blk_one')).toEqual({ state: 'blocked', identityKey: k, held: 0, verified: false, wasVerified: false });
    expect(await a.client.identity.status('blk_pinless')).toEqual({ state: 'blocked', held: 0, verified: false, wasVerified: false });
  });

  it('accepting a changed key queues our profile key to the contact when it had been sent before', async () => {
    const { a, b, impostor } = await changedBySend();
    expect((await contactOf(a, b.username))!.profileKeySent).toBe(true);
    const batches = a.store.batches.length;
    await a.client.identity.accept(b.username);
    const acceptBatch = a.store.batches.slice(batches).find((ops) => delsKey(ops, keys.session(b.username, impostor.deviceId)));
    expect(acceptBatch).toBeDefined();
    const queued = acceptBatch!
      .filter((o) => o.type === 'put' && o.key.startsWith(keys.outboxPrefix))
      .map((o) => JSON.parse((o as { value: string }).value) as OutboxRecord)
      .filter((e) => e.kind === 'profile_key');
    expect(queued.map((e) => e.to)).toEqual([b.username]);
  });

  it('a message already read is not given a reason or reported queued when the send waits on a changed bundle', async () => {
    const { a, b, id } = await changedBySend();
    const entry = (await outbox(a)).find((e) => e.id === id)!;
    const messageKey = keys.message(b.username, entry.at, id);
    const message = (await readJson<MessageRecord>(a.store, messageKey))!;
    await a.store.batch([put(messageKey, { ...message, status: 'read', reason: null }), put(keys.outbox(entry.at, id), { ...entry, reason: null })]);
    const events: ClientEvents['sent'][] = [];
    a.client.on('sent', (e) => events.push(e));
    a.clock.advance(10 * 60_000);
    a.outbox.wake();
    await expect.poll(async () => (await outbox(a)).find((e) => e.id === id)?.reason, WAIT).toBe('identity_changed');
    expect(await readJson<MessageRecord>(a.store, messageKey)).toMatchObject({ status: 'read', reason: null });
    expect(events.filter((e) => e.id === id)).toEqual([]);
  });

  it('send waits on a changed bundle', async () => {
    const { a, b, ra, impostor, id, log } = await changedBySend();
    expect(await messageOf(a, b.username, id)).toMatchObject({ status: 'queued', reason: 'identity_changed' });
    await expect.poll(() => ra.identityChanged, WAIT).toEqual([{ username: b.username }]);
    expect(posts(a, b.username, log)).toEqual([]);
    expect(await a.client.identity.status(b.username)).toEqual({
      state: 'changed',
      identityKey: peerKey(impostor),
      newIdentityKey: await keyOf(b),
      held: 0, verified: false, wasVerified: false,
    });

    const second = await a.client.send(b.username, 'again');
    await expect.poll(async () => (await messageOf(a, b.username, second.id))?.reason, WAIT).toBe('identity_changed');
    a.outbox.wake();
    await settle();
    expect(ra.identityChanged).toHaveLength(1);
    expect(posts(a, b.username, log)).toEqual([]);
    expect(await messageOf(a, b.username, second.id)).toMatchObject({ status: 'queued', reason: 'identity_changed' });
    expect(await bodies(b, a.username)).toEqual([]);
  });

  it('held on receive', async () => {
    const { a, b, ra } = await pair();
    await a.client.send(b.username, 'hello b');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['hello b']);
    await b.client.send(a.username, 'hello a');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['hello b', 'hello a']);

    const impostor = new RawPeer(b.username);
    for (let i = 0; i < 11; i++) await world.rawSend(b, impostor, a, `forged ${i}`, { fresh: true });
    await expect.poll(() => world.queued(a), WAIT).toEqual([]);
    await expect.poll(() => heldOf(a, b.username), WAIT).toBe(10);
    expect(await a.store.list(keys.heldPrefix(b.username))).toHaveLength(10);
    expect(ra.identityChanged).toEqual([{ username: b.username }]);
    expect(await bodies(a, b.username)).toEqual(['hello b', 'hello a']);
    expect((await a.client.identity.status(b.username)).state).toBe('changed');
  });

  it('accept delivers', async () => {
    const { a, b, rb, impostor, id } = await changedBySend();
    const batches = a.store.batches.length;
    await a.client.identity.accept(b.username);
    // One batch re-pins and deletes the impostor's sessions.
    const acceptBatch = a.store.batches
      .slice(batches)
      .find((ops) => delsKey(ops, keys.session(b.username, impostor.deviceId)));
    expect(acceptBatch).toBeDefined();
    const pinOp = acceptBatch!.find((o) => o.type === 'put' && o.key === keys.contact(b.username));
    expect(pinOp).toBeDefined();
    expect(JSON.parse((pinOp as { value: string }).value)).toMatchObject({
      identityKey: await keyOf(b),
      state: 'trusted',
      changedKey: null,
      listVersion: 0,
      deviceIds: [],
    });

    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['for real b']);
    await expect.poll(async () => (await messageOf(a, b.username, id))?.status, WAIT).toBe('sent');
    expect(rb.message.map((e) => e.message.id)).toEqual([id]);
    expect(await a.client.identity.status(b.username)).toEqual({ state: 'trusted', identityKey: await keyOf(b), held: 0, verified: false, wasVerified: false });
    const bDevice = (await loadAccount(b.store))!.deviceId!;
    const session = await loadSessions(a.store, b.username, bDevice);
    expect(toBase64Url(session!.current.remoteIdentityKey)).toBe(await keyOf(b));
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
  });

  it('accept replays held messages', async () => {
    const { a, b, ra } = await pair();
    const impostor = new RawPeer(b.username);
    await world.rawSend(b, impostor, a, 'impostor first');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['impostor first']);
    for (const t of ['one', 'two', 'three']) await b.client.send(a.username, t);
    await expect.poll(() => heldOf(a, b.username), WAIT).toBe(3);
    expect(ra.identityChanged).toEqual([{ username: b.username }]);
    expect(await bodies(a, b.username)).toEqual(['impostor first']);

    await a.client.identity.accept(b.username);
    expect(await bodies(a, b.username)).toEqual(['impostor first', 'one', 'two', 'three']);
    expect(await a.store.list(keys.heldPrefix(b.username))).toEqual([]);
    expect(await a.client.identity.status(b.username)).toEqual({ state: 'trusted', identityKey: await keyOf(b), held: 0, verified: false, wasVerified: false });
    expect(ra.message.map((e) => e.message.body)).toEqual(['impostor first', 'one', 'two', 'three']);
    expect((await contactOf(a, b.username))?.heldCount).toBe(0);
  });

  it('reject', async () => {
    const { a, b, ra, impostor, id } = await changedBySend();
    await b.client.send(a.username, 'held one');
    await expect.poll(() => heldOf(a, b.username), WAIT).toBe(1);
    const sentBefore = ra.sent.length;

    await a.client.identity.reject(b.username);
    expect(await a.store.list(keys.heldPrefix(b.username))).toEqual([]);
    expect(await a.client.identity.status(b.username)).toEqual({
      state: 'changed',
      identityKey: peerKey(impostor),
      newIdentityKey: await keyOf(b),
      held: 0, verified: false, wasVerified: false,
    });
    expect(await messageOf(a, b.username, id)).toMatchObject({ status: 'failed', reason: 'identity_changed' });
    expect(ra.sent.slice(sentBefore)).toEqual([{ id, conversation: b.username, status: 'failed', reason: 'identity_changed' }]);
    // The entry is kept for a later `retry`.
    expect((await outbox(a)).map((e) => e.id)).toEqual([id]);

    // The same other key's next message is held again; no second event.
    await b.client.send(a.username, 'held two');
    await expect.poll(() => heldOf(a, b.username), WAIT).toBe(1);
    expect(ra.identityChanged).toEqual([{ username: b.username }]);
    expect(await bodies(a, b.username)).toEqual(['from the impostor', 'for real b']);

    await a.client.identity.accept(b.username);
    expect(await bodies(a, b.username)).toEqual(['from the impostor', 'for real b', 'held two']);
    await settle();
    // A failed message stays failed until retried.
    expect(await messageOf(a, b.username, id)).toMatchObject({ status: 'failed' });
    await a.client.retry(id);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['held one', 'held two', 'for real b']);
    await expect.poll(async () => (await messageOf(a, b.username, id))?.status, WAIT).toBe('sent');
  });

  it('accept or reject on a trusted or unknown contact', async () => {
    const { a, b } = await pair();
    await rejectsWith(a.client.identity.accept(b.username), 'invalid_state');
    await rejectsWith(a.client.identity.reject(b.username), 'invalid_state');
    await a.client.send(b.username, 'hi');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['hi']);
    await rejectsWith(a.client.identity.accept(b.username), 'invalid_state');
    await rejectsWith(a.client.identity.reject(b.username), 'invalid_state');
    await rejectsWith(a.client.identity.accept('not a name!'), 'invalid_request');
    await rejectsWith(a.client.identity.reject(''), 'invalid_request');
    const nobody = world.newClient('nobody');
    await rejectsWith(nobody.client.identity.accept(b.username), 'not_signed_in');
    await rejectsWith(nobody.client.identity.reject(b.username), 'not_signed_in');
  });

  it('stranger first message pins', async () => {
    const { a, b, ra } = await pair();
    const name = `stranger_${randomBytes(6).toString('hex')}`;
    expect(await a.client.identity.status(name)).toEqual({ state: 'unpinned', held: 0, verified: false, wasVerified: false });
    const first = new RawPeer(name);
    await world.rawSend(b, first, a, 'hello');
    await expect.poll(() => bodies(a, name), WAIT).toEqual(['hello']);
    expect(await a.client.identity.status(name)).toEqual({ state: 'trusted', identityKey: peerKey(first), held: 0, verified: false, wasVerified: false });

    const second = new RawPeer(name);
    await world.rawSend(b, second, a, 'me too');
    await expect.poll(() => heldOf(a, name), WAIT).toBe(1);
    expect(await a.client.identity.status(name)).toEqual({
      state: 'changed',
      identityKey: peerKey(first),
      newIdentityKey: peerKey(second),
      held: 1, verified: false, wasVerified: false,
    });
    expect(ra.identityChanged).toEqual([{ username: name }]);
    expect(await bodies(a, name)).toEqual(['hello']);
  });

  it('own username', async () => {
    const { a, b, ra } = await pair();
    const a2 = await world.addDevice(a);
    const a2Device = (await loadAccount(a2.store))!.deviceId!;
    const forger = generateIdentityKeyPair();
    const forged = forgedBundle(forger, a.username, a2Device);

    // Pure check: against the account's own key, another key is a bad answer, never a change.
    const own = storedIdentity((await loadAccount(a.store))!.identityPrivateKey).signing.publicKey;
    let err: unknown;
    try {
      verifyPinnedBundle(a.username, own, 0, forged, true);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OrbitError);
    expect((err as OrbitError).code).toBe('bad_response');
    // For another user the same mismatch is a change.
    expect(verifyPinnedBundle(b.username, own, 0, forgedBundle(forger, b.username, 1), false).kind).toBe('changed');

    // Through the send path: the own-device copy meets the rewritten own bundle.
    a.transport.onRequest(isBundle(a.username), { respond: { status: 200, body: forged } });
    const log = a.transport.log.length;
    const { id } = await a.client.send(b.username, 'synced?');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['synced?']);
    await expect.poll(async () => (await outbox(a))[0]?.reason, WAIT).toBe('server');
    expect((await outbox(a))[0]).toMatchObject({ id, attempts: 1 });
    expect(a.transport.log.slice(log).filter(isBundle(a.username))).toHaveLength(1);
    expect(posts(a, a.username, log)).toEqual([]);
    expect(ra.identityChanged).toEqual([]);
    expect((await contactOf(a, a.username))?.state ?? 'trusted').toBe('trusted');
    expect((await contactOf(a, a.username))?.changedKey ?? null).toBeNull();
    expect(await messageOf(a, b.username, id)).toMatchObject({ status: 'sent' });
  });

  it('accept re-holds an envelope from yet another key', async () => {
    const { a, b, ra } = await pair();
    const name = `mixed_${randomBytes(6).toString('hex')}`;
    const k1 = new RawPeer(name);
    const k2 = new RawPeer(name);
    const k3 = new RawPeer(name);
    await world.rawSend(b, k1, a, 'k1');
    await expect.poll(() => bodies(a, name), WAIT).toEqual(['k1']);
    await world.rawSend(b, k2, a, 'k2');
    await world.rawSend(b, k3, a, 'k3');
    await expect.poll(() => heldOf(a, name), WAIT).toBe(2);
    expect((await a.client.identity.status(name)).newIdentityKey).toBe(peerKey(k3));
    // k2 and then k3 each changed the key on offer: two events.
    expect(ra.identityChanged).toEqual([{ username: name }, { username: name }]);

    // The newest key is accepted; the envelope from k2 goes through receive again and is held again.
    await a.client.identity.accept(name);
    expect(await bodies(a, name)).toEqual(['k1', 'k3']);
    expect(await a.client.identity.status(name)).toEqual({
      state: 'changed',
      identityKey: peerKey(k3),
      newIdentityKey: peerKey(k2),
      held: 1, verified: false, wasVerified: false,
    });
    expect(ra.identityChanged).toEqual([{ username: name }, { username: name }, { username: name }]);

    await a.client.identity.accept(name);
    expect(await bodies(a, name)).toEqual(['k1', 'k3', 'k2']);
    expect(await a.client.identity.status(name)).toEqual({ state: 'trusted', identityKey: peerKey(k2), held: 0, verified: false, wasVerified: false });
  });

  it('a third key while changed is reported; accept with expectedKey pins only the key the user saw', async () => {
    const { a, b, ra } = await pair();
    const name = `swap_${randomBytes(6).toString('hex')}`;
    const k1 = new RawPeer(name);
    const k2 = new RawPeer(name);
    const k3 = new RawPeer(name);
    await world.rawSend(b, k1, a, 'k1');
    await expect.poll(() => bodies(a, name), WAIT).toEqual(['k1']);
    await world.rawSend(b, k2, a, 'k2');
    await expect.poll(() => heldOf(a, name), WAIT).toBe(1);
    expect(ra.identityChanged).toEqual([{ username: name }]);
    // What the user reads and decides on.
    const seen = (await a.client.identity.status(name)).newIdentityKey;
    expect(seen).toBe(peerKey(k2));

    // Anyone can claim the name: a third key replaces the one on offer, and that is reported.
    await world.rawSend(b, k3, a, 'k3');
    await expect.poll(() => heldOf(a, name), WAIT).toBe(2);
    expect((await a.client.identity.status(name)).newIdentityKey).toBe(peerKey(k3));
    expect(ra.identityChanged).toEqual([{ username: name }, { username: name }]);
    // The same key again changes nothing on offer: no further event.
    await world.rawSend(b, k3, a, 'k3 again', { fresh: true });
    await expect.poll(() => heldOf(a, name), WAIT).toBe(3);
    expect(ra.identityChanged).toHaveLength(2);

    // An accept of the key the user saw no longer matches: refused, nothing changes.
    const batches = a.store.batches.length;
    await rejectsWith(a.client.identity.accept(name, { expectedKey: seen! }), 'invalid_state');
    expect(a.store.batches.length).toBe(batches);
    expect(await a.client.identity.status(name)).toEqual({ state: 'changed', identityKey: peerKey(k1), newIdentityKey: peerKey(k3), held: 3, verified: false, wasVerified: false });
    expect(await bodies(a, name)).toEqual(['k1']);
    await rejectsWith(a.client.identity.accept(name, { expectedKey: 5 as unknown as string }), 'invalid_request');
    await rejectsWith(a.client.identity.accept(name, null as unknown as { expectedKey?: string }), 'invalid_request');

    // The key on offer is accepted; the envelope from k2 is held again under the new pin.
    await a.client.identity.accept(name, { expectedKey: peerKey(k3) });
    expect(await bodies(a, name)).toEqual(['k1', 'k3', 'k3 again']);
    expect(await a.client.identity.status(name)).toEqual({ state: 'changed', identityKey: peerKey(k3), newIdentityKey: peerKey(k2), held: 1, verified: false, wasVerified: false });
    expect(ra.identityChanged).toHaveLength(3);
    await a.client.identity.accept(name, { expectedKey: peerKey(k2) });
    expect(await a.client.identity.status(name)).toEqual({ state: 'trusted', identityKey: peerKey(k2), held: 0, verified: false, wasVerified: false });
    expect(await bodies(a, name)).toEqual(['k1', 'k3', 'k3 again', 'k2']);
    // A trusted contact with nothing held: still `invalid_state`, with or without the option.
    await rejectsWith(a.client.identity.accept(name, { expectedKey: peerKey(k2) }), 'invalid_state');
  });

  it('an accept interrupted before its replay finishes it at the next start', async () => {
    const { a, b, ra } = await pair();
    const impostor = new RawPeer(b.username);
    await world.rawSend(b, impostor, a, 'impostor first');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['impostor first']);
    await b.client.send(a.username, 'held');
    await expect.poll(() => heldOf(a, b.username), WAIT).toBe(1);

    const heldKey = keys.held(b.username, 0);
    a.store.failBatch((ops) => delsKey(ops, heldKey));
    await expect(a.client.identity.accept(b.username)).rejects.toThrow('crash');
    expect((await contactOf(a, b.username))?.state).toBe('trusted');
    expect(await a.store.list(keys.heldPrefix(b.username))).toHaveLength(1);
    expect(await bodies(a, b.username)).toEqual(['impostor first']);
    expect(ra.identityChanged).toHaveLength(1);

    await a.client.stop();
    const again = world.reopen(a);
    const r2 = listen(again);
    await start(again, r2);
    expect(await bodies(again, b.username)).toEqual(['impostor first', 'held']);
    expect(await again.store.list(keys.heldPrefix(b.username))).toEqual([]);
    expect(await again.client.identity.status(b.username)).toEqual({ state: 'trusted', identityKey: await keyOf(b), held: 0, verified: false, wasVerified: false });
  });
});
