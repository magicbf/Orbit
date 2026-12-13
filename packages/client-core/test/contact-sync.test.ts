import { randomBytes, toBase64Url } from '@orbit/crypto';
import { encodeContent } from '@orbit/protocol';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { storedIdentity } from '../src/prekeys';
import { keys, listJson, loadAccount, newContact, put, readJson, type ContactRecord, type MessageRecord, type OutboxRecord } from '../src/state';
import type { ClientEvents } from '../src/types';
import { newMessageId, RawPeer } from './helpers/raw-peer';
import { createWorld, receive, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
const started: TestClient[] = [];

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
      deliveryTokenPerAccountPerHour: unlimited,
      sealedSendsPerIpPerHour: unlimited,
      sealedBundlesPerIpPerHour: unlimited,
      sealedSendsPerRecipientPerHour: unlimited,
      bundlesPerAccountPerHour: unlimited,
      bundleTargetsPerAccountPerHour: unlimited,
      bundlesPerIpPerHour: unlimited,
      linkPerAccountPerHour: unlimited,
    },
  });
});

afterEach(async () => {
  for (const c of started.splice(0)) await c.client.stop();
});

afterAll(async () => {
  await world.close();
});

async function start(c: TestClient): Promise<void> {
  started.push(c);
  const states: string[] = [];
  c.client.on('connection', (e) => states.push(e.state));
  await c.client.start();
  await expect.poll(() => states.at(-1), WAIT).toBe('online');
}

const contactOf = (c: TestClient, u: string): Promise<ContactRecord | undefined> => readJson<ContactRecord>(c.store, keys.contact(u));
const keyOf = async (c: TestClient): Promise<string> => toBase64Url(storedIdentity((await loadAccount(c.store))!.identityPrivateKey).signing.publicKey);
const outboxOf = async (c: TestClient): Promise<OutboxRecord[]> => (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value);
const requestCount = async (c: TestClient): Promise<number> => (await c.client.requests.list()).length;
const stateOf = async (c: TestClient, u: string): Promise<string | undefined> => (await contactOf(c, u))?.state;

/** Alice has two started devices; bob's first message waits as a request on both. */
async function requested(name: string): Promise<{ a1: TestClient; a2: TestClient; b: TestClient }> {
  const a1 = world.newClient(`${name}a`, { shareProfileKey: true });
  const b = world.newClient(`${name}b`, { shareProfileKey: true });
  await world.signUp(a1);
  await world.signUp(b);
  const a2 = await world.addDevice(a1);
  await start(a1);
  await start(a2);
  await start(b);
  await b.client.send(a1.username, 'hello alice');
  await expect.poll(() => requestCount(a1), WAIT).toBe(1);
  await expect.poll(() => requestCount(a2), WAIT).toBe(1);
  return { a1, a2, b };
}

describe('contact_state sync', () => {
  it('an accept on one device shows on the other, without echo or a second profile key', async () => {
    const { a1, a2, b } = await requested('ac');
    const changed: ClientEvents['requestChanged'][] = [];
    a2.client.on('requestChanged', (e) => changed.push(e));
    await a1.client.requests.accept(b.username);
    await expect.poll(() => stateOf(a2, b.username), WAIT).toBe('trusted');
    expect(await a2.client.requests.list()).toEqual([]);
    expect(changed).toEqual([{ username: b.username }]);
    expect((await a2.client.messages(b.username)).map((m) => m.body)).toEqual(['hello alice']);
    // No echo: neither device keeps an entry, and a2 queued nothing.
    await expect.poll(async () => (await outboxOf(a1)).length, WAIT).toBe(0);
    expect(await outboxOf(a2)).toEqual([]);
    expect((await contactOf(a2, b.username))!.profileKeySent).toBe(true);
  });

  it('a delete on one device deletes the request on the other', async () => {
    const { a1, a2, b } = await requested('dl');
    await a1.client.requests.delete(b.username);
    await expect.poll(() => requestCount(a2), WAIT).toBe(0);
    expect(await contactOf(a2, b.username)).toBeUndefined();
    expect(await a2.client.messages(b.username)).toEqual([]);
  });

  it('a block after the other device accepted leaves both blocked, with no second rotation', async () => {
    const { a1, a2, b } = await requested('bl');
    await a2.client.requests.accept(b.username);
    await expect.poll(() => stateOf(a1, b.username), WAIT).toBe('trusted');
    await a1.client.contacts.block(b.username);
    await expect.poll(() => stateOf(a2, b.username), WAIT).toBe('blocked');
    expect(await a2.client.contacts.blocked()).toEqual([b.username]);
    expect(await a2.client.messages(b.username)).toEqual([]);
    expect((await contactOf(a2, b.username))!.identityKey).toBe(await keyOf(b));
    // a1 rotated and shared the key; a2 adopts it and did not rotate itself.
    await expect.poll(async () => (await loadAccount(a2.store))!.profileKey, WAIT).toBe((await loadAccount(a1.store))!.profileKey);
    await expect.poll(async () => (await outboxOf(a1)).length, WAIT).toBe(0);
    expect(await outboxOf(a2)).toEqual([]);
  });

  it('a block and then an unblock on one device end blank on the other', async () => {
    const { a1, a2, b } = await requested('ord');
    await a1.client.contacts.block(b.username);
    await expect.poll(() => stateOf(a2, b.username), WAIT).toBe('blocked');
    await a1.client.contacts.unblock(b.username);
    await expect.poll(() => contactOf(a2, b.username), WAIT).toBeUndefined();
    expect(await a2.client.contacts.blocked()).toEqual([]);
  });

  it('verify and unverify on one device show on the other', async () => {
    const { a1, a2, b } = await requested('vf');
    await a1.client.requests.accept(b.username);
    await expect.poll(() => stateOf(a2, b.username), WAIT).toBe('trusted');
    await a1.client.contacts.verify(b.username);
    await expect.poll(async () => (await a2.client.identity.status(b.username)).verified, WAIT).toBe(true);
    expect((await contactOf(a2, b.username))!.verifiedKey).toBe(await keyOf(b));
    await a1.client.contacts.unverify(b.username);
    await expect.poll(async () => (await a2.client.identity.status(b.username)).verified, WAIT).toBe(false);
    expect((await contactOf(a2, b.username))!.verifiedKey).toBeUndefined();
  });

  it('accepting a changed key clears the verification on the other device too', async () => {
    const { a1, a2, b } = await requested('ck');
    await a1.client.requests.accept(b.username);
    await expect.poll(() => stateOf(a2, b.username), WAIT).toBe('trusted');
    await a1.client.contacts.verify(b.username);
    await expect.poll(async () => (await a2.client.identity.status(b.username)).verified, WAIT).toBe(true);
    // Both devices have seen the same new key under bob's name (a two-device account cannot be reached by rawSend).
    const impostorKey = toBase64Url(new RawPeer(b.username).identity.signing.publicKey);
    for (const d of [a1, a2]) {
      await d.core.queue.run(async () => {
        const c = (await contactOf(d, b.username))!;
        await d.store.batch([{ type: 'put', key: keys.contact(b.username), value: JSON.stringify({ ...c, state: 'changed', changedKey: impostorKey }) }]);
      });
    }
    expect(await a1.client.identity.status(b.username)).toMatchObject({ state: 'changed', wasVerified: true });
    expect(await a2.client.identity.status(b.username)).toMatchObject({ state: 'changed', wasVerified: true });
    await a1.client.identity.accept(b.username, { expectedKey: impostorKey });
    await expect.poll(async () => (await a2.client.identity.status(b.username)).state, WAIT).toBe('trusted');
    expect(await a2.client.identity.status(b.username)).toMatchObject({ identityKey: impostorKey, verified: false, wasVerified: false });
    expect((await contactOf(a2, b.username))!.verifiedKey).toBeUndefined();
  });
});

/** One real second device, listed; a raw peer plays it. */
async function rawOwn(): Promise<{ a: TestClient; own: RawPeer; send(content: object, o?: { first?: boolean }): Promise<Uint8Array> }> {
  const a = world.newClient('raw', { shareProfileKey: true });
  await world.signUp(a);
  const second = await world.addDevice(a);
  const own = await RawPeer.ownDevice(a.store, (await loadAccount(second.store))!.deviceId!);
  let first = true;
  const bundle = await own.bundleOf(a.store);
  return {
    a,
    own,
    async send(content) {
      const plaintext = encodeContent({ id: newMessageId(), t: 1, ...content } as Parameters<typeof encodeContent>[0]);
      const env = first ? own.raw(plaintext, { bundle }) : own.raw(plaintext);
      first = false;
      return env;
    },
  };
}

describe('contact_state receive', () => {
  it('ignores a decision for another key, creates a missing record in its state, and drops an unlisted device', async () => {
    const { a, send } = await rawOwn();
    const bobKey = toBase64Url(randomBytes(32));
    const other = toBase64Url(randomBytes(32));
    const bob = 'bob_unknown';
    // No local record: created in that state with the pin.
    expect(await receive(a, await send({ kind: 'contact_state', username: bob, identityKey: bobKey, state: 'trusted', verified: true }))).toBe('stored');
    expect(await contactOf(a, bob)).toMatchObject({ state: 'trusted', identityKey: bobKey, verified: true, verifiedKey: bobKey });
    // A decision naming another key changes nothing.
    const snapshot = await a.store.snapshot();
    const outcome = await receive(a, await send({ kind: 'contact_state', username: bob, identityKey: other, state: 'blocked', verified: false }));
    expect(outcome).toBe('stored');
    const after = await a.store.snapshot();
    expect(await contactOf(a, bob)).toMatchObject({ state: 'trusted', identityKey: bobKey, verified: true });
    expect(Object.keys(after).filter((k) => k.startsWith('contact/'))).toEqual(Object.keys(snapshot).filter((k) => k.startsWith('contact/')));
    // The matching key blocks, and nothing is queued (no rotation, no echo).
    expect(await receive(a, await send({ kind: 'contact_state', username: bob, identityKey: bobKey, state: 'blocked', verified: false }))).toBe('stored');
    expect(await contactOf(a, bob)).toMatchObject({ state: 'blocked', identityKey: bobKey });
    expect(await outboxOf(a)).toEqual([]);
    expect((await loadAccount(a.store))!.rotationPending).toBeUndefined();
    expect(await receive(a, await send({ kind: 'contact_state', username: bob, identityKey: bobKey, state: 'deleted', verified: false }))).toBe('stored');
    expect(await contactOf(a, bob)).toBeUndefined();

    // A device that holds the identity but is not listed is dropped as unsupported.
    const unlisted = await RawPeer.ownDevice(a.store, 9);
    const dropped = unlisted.raw(encodeContent({ id: newMessageId(), t: 1, kind: 'contact_state', username: bob, identityKey: bobKey, state: 'blocked', verified: false }), {
      bundle: await unlisted.bundleOf(a.store),
    });
    const before = await a.store.snapshot();
    expect(await receive(a, dropped)).toBe('dropped');
    expect(await a.store.snapshot()).toEqual(before);
    expect(await contactOf(a, bob)).toBeUndefined();
  });

  /** A pinless record of `bob` with one message in its history, as a chat started on another own device leaves it. */
  async function pinless(a: TestClient, bob: string): Promise<void> {
    const msg: MessageRecord = { v: 1, id: 'm1', conversation: bob, direction: 'out', body: 'earlier', at: 10, status: 'sent', reason: null };
    await a.store.batch([put(keys.contact(bob), { ...newContact(bob), lastMessage: { at: 10, id: 'm1' } }), put(keys.message(bob, 10, 'm1'), msg)]);
  }

  it('a block for a name whose local record has no pin applies: the history goes and later messages are dropped', async () => {
    const { a, send } = await rawOwn();
    const bob = 'bob_pinless';
    const bobKey = toBase64Url(randomBytes(32));
    await pinless(a, bob);
    expect(await receive(a, await send({ kind: 'contact_state', username: bob, identityKey: bobKey, state: 'blocked', verified: false }))).toBe('stored');
    expect(await contactOf(a, bob)).toMatchObject({ state: 'blocked', identityKey: bobKey });
    expect(await a.client.messages(bob)).toEqual([]);
    expect(await a.client.contacts.blocked()).toEqual([bob]);
    // Bob's later message never reaches the screen.
    const shown: string[] = [];
    a.client.on('message', (e) => shown.push(e.message.body));
    const peer = new RawPeer(bob);
    expect(await receive(a, peer.first(await peer.bundleOf(a.store), 'hello again').envelope, { stranger: true })).toBe('dropped');
    expect(shown).toEqual([]);
    expect(await a.client.messages(bob)).toEqual([]);
  });

  it('an accept or verify for a name whose local record has no pin takes the pin and keeps the history', async () => {
    const { a, send } = await rawOwn();
    const bob = 'bob_pinless2';
    const bobKey = toBase64Url(randomBytes(32));
    await pinless(a, bob);
    expect(await receive(a, await send({ kind: 'contact_state', username: bob, identityKey: bobKey, state: 'trusted', verified: true }))).toBe('stored');
    expect(await contactOf(a, bob)).toMatchObject({ state: 'trusted', identityKey: bobKey, verified: true, verifiedKey: bobKey, lastMessage: { at: 10, id: 'm1' } });
    expect((await a.client.messages(bob)).map((m) => m.body)).toEqual(['earlier']);
    // The pin is set now: a decision for another key changes nothing.
    expect(await receive(a, await send({ kind: 'contact_state', username: bob, identityKey: toBase64Url(randomBytes(32)), state: 'blocked', verified: false }))).toBe('stored');
    expect(await contactOf(a, bob)).toMatchObject({ state: 'trusted', identityKey: bobKey });
  });

  it('a sync text to a name that is blocked on this device is dropped', async () => {
    const { a, send } = await rawOwn();
    const bob = 'bob_blocked';
    await a.store.batch([put(keys.contact(bob), { ...newContact(bob), state: 'blocked', identityKey: toBase64Url(randomBytes(32)) })]);
    const shown: string[] = [];
    a.client.on('message', (e) => shown.push(e.message.body));
    expect(await receive(a, await send({ kind: 'text', body: 'to blocked bob', syncTo: bob }))).toBe('dropped');
    expect(shown).toEqual([]);
    expect(await a.client.messages(bob)).toEqual([]);
    expect(await contactOf(a, bob)).toMatchObject({ state: 'blocked' });
  });

  it('a decision about the own name is dropped', async () => {
    const { a, send } = await rawOwn();
    const env = await send({ kind: 'contact_state', username: a.username, identityKey: toBase64Url(randomBytes(32)), state: 'blocked', verified: false });
    expect(await receive(a, env)).toBe('dropped');
    expect(await contactOf(a, a.username)).toBeUndefined();
  });
});
