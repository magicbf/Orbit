import { randomBytes, toBase64Url } from '@orbit/crypto';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { keys, listJson, put, readJson, type ContactRecord, type MessageRecord, type OutboxRecord } from '../src/state';
import type { ClientEvents, Message } from '../src/types';
import { createWorld, type TestClient, type World } from './helpers/world';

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

const outboxOf = async (c: TestClient): Promise<OutboxRecord[]> => (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value);
const idle = (c: TestClient) => expect.poll(async () => (await outboxOf(c)).length, WAIT).toBe(0);
const msgs = (c: TestClient, u: string): Promise<Message[]> => c.client.messages(u, { limit: 500 });
const statusOf = async (c: TestClient, u: string, body: string): Promise<string | undefined> => (await msgs(c, u)).find((m) => m.body === body)?.status;
const contactOf = (c: TestClient, u: string): Promise<ContactRecord | undefined> => readJson<ContactRecord>(c.store, keys.contact(u));
const postsTo = (c: TestClient, u: string, from = 0): number =>
  c.transport.log.slice(from).filter((r) => r.method === 'POST' && (r.path === `/v1/messages/${u}` || r.path === `/v1/sealed/messages/${u}`)).length;

/** Alice sent two messages to bob; bob accepted her request; both started and quiet. */
async function chat(name: string): Promise<{ a: TestClient; b: TestClient }> {
  const a = world.newClient(`${name}a`, { shareProfileKey: true });
  const b = world.newClient(`${name}b`, { shareProfileKey: true });
  await world.signUp(a);
  await world.signUp(b);
  await start(a);
  await start(b);
  await a.client.send(b.username, 'one');
  await a.client.send(b.username, 'two');
  await expect.poll(async () => (await b.client.requests.list()).length, WAIT).toBe(1);
  await expect.poll(async () => (await msgs(b, a.username)).length, WAIT).toBe(2);
  await b.client.requests.accept(a.username);
  await idle(a);
  await idle(b);
  await expect.poll(async () => (await contactOf(a, b.username))?.profileKey !== undefined, WAIT).toBe(true);
  // The request's own messages are never receipted (spec 5.2); 'three' arrives once the chat is a conversation.
  await a.client.send(b.username, 'three');
  await expect.poll(async () => (await msgs(b, a.username)).length, WAIT).toBe(3);
  await idle(a);
  return { a, b };
}

const last = async (c: TestClient, u: string): Promise<Message> => (await msgs(c, u)).filter((m) => m.direction === 'in').at(-1) as Message;

/** A `read` entry queued by hand (a receipt the normal path would not send). */
async function queueRead(c: TestClient, to: string, ids: string[]): Promise<void> {
  const at = c.clock.now();
  const id = toBase64Url(randomBytes(16));
  const entry: OutboxRecord = {
    v: 1, id, at, to, kind: 'read', read: { ids },
    legs: [{ target: to, version: 0, envelopes: [], done: false }],
    attempts: 0, nextAttemptAt: at, reason: null, staleStreak: 0,
  };
  await c.store.batch([put(keys.outbox(at, id), entry)]);
  c.outbox.wake();
}

describe('read receipts', () => {
  it('marks the sender\'s messages read, once, and a second markRead sends nothing', async () => {
    const { a, b } = await chat('rr');
    expect(await statusOf(a, b.username, 'three')).toBe('sent');
    const events: ClientEvents['read'][] = [];
    a.client.on('read', (e) => events.push(e));
    const upTo = await last(b, a.username);
    await b.client.markRead(a.username, upTo);
    await expect.poll(() => statusOf(a, b.username, 'three'), WAIT).toBe('read');
    expect(await statusOf(a, b.username, 'one')).toBe('sent');
    expect(events).toHaveLength(1);
    expect(events[0]!.conversation).toBe(b.username);
    expect(events[0]!.ids).toHaveLength(1);
    await idle(b);
    const mark = postsTo(b, a.username);
    await b.client.markRead(a.username, upTo);
    await b.client.markRead(a.username, (await msgs(b, a.username))[0]!);
    expect((await outboxOf(b)).filter((e) => e.kind === 'read')).toEqual([]);
    expect(postsTo(b, a.username)).toBe(mark);
  });

  it('with receipts off on the reader, no receipt goes out (but the read moves on)', async () => {
    const { a, b } = await chat('ro');
    await b.client.settings.set({ readReceipts: false });
    await idle(b);
    const mark = postsTo(b, a.username);
    await b.client.markRead(a.username, await last(b, a.username));
    expect((await outboxOf(b)).filter((e) => e.kind === 'read' && e.to === a.username)).toEqual([]);
    await idle(b);
    expect(postsTo(b, a.username)).toBe(mark);
    expect(await statusOf(a, b.username, 'three')).toBe('sent');
  });

  it('with receipts off on the sender, an incoming receipt is ignored', async () => {
    const { a, b } = await chat('ri');
    await a.client.settings.set({ readReceipts: false });
    await idle(a);
    let events = 0;
    a.client.on('read', () => events++);
    await b.client.markRead(a.username, await last(b, a.username));
    await idle(b);
    await new Promise((r) => setTimeout(r, 300));
    expect(await statusOf(a, b.username, 'three')).toBe('sent');
    expect(events).toBe(0);
    // Switched on again, the ignored receipt does not come back.
    await a.client.settings.set({ readReceipts: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(await statusOf(a, b.username, 'three')).toBe('sent');
  });

  it('off, read, on: nothing is sent for what was read while off', async () => {
    const { a, b } = await chat('oo');
    await b.client.settings.set({ readReceipts: false });
    await b.client.markRead(a.username, await last(b, a.username));
    await b.client.settings.set({ readReceipts: true });
    await idle(b);
    const mark = postsTo(b, a.username);
    await b.client.markRead(a.username, await last(b, a.username));
    expect((await outboxOf(b)).filter((e) => e.kind === 'read' && e.to === a.username)).toEqual([]);
    expect(postsTo(b, a.username)).toBe(mark);
    await new Promise((r) => setTimeout(r, 300));
    expect(await statusOf(a, b.username, 'three')).toBe('sent');
    // A newer message read after switching on does get a receipt.
    await a.client.send(b.username, 'four');
    await expect.poll(async () => (await msgs(b, a.username)).length, WAIT).toBe(4);
    await b.client.markRead(a.username, await last(b, a.username));
    await expect.poll(() => statusOf(a, b.username, 'four'), WAIT).toBe('read');
    expect(await statusOf(a, b.username, 'three')).toBe('sent');
  });

  it('a receipt that arrives while the message is still queued ends as read', async () => {
    const { a, b } = await chat('rq');
    // The server gets the message, the reply is lost: alice keeps it queued.
    a.transport.onRequest((r) => r.method === 'POST' && r.path.includes(`/messages/${b.username}`), 'fail-after', 1);
    await a.client.send(b.username, 'four');
    await expect.poll(() => statusOf(a, b.username, 'four'), WAIT).toBe('queued');
    await expect.poll(async () => (await msgs(b, a.username)).length, WAIT).toBe(4);
    await b.client.markRead(a.username, await last(b, a.username));
    await expect.poll(() => statusOf(a, b.username, 'four'), WAIT).toBe('read');
    // The retry now finishes; the message must not go back to sent.
    a.clock.advance(10 * 60_000);
    a.outbox.wake();
    await idle(a);
    expect(await statusOf(a, b.username, 'four')).toBe('read');
  });

  it('sends no receipt for a request or a blocked name, and drops a receipt from either', async () => {
    const { a, b } = await chat('rb');
    // Alice's view of bob turns into a request: a receipt from bob is dropped.
    const rec = (await contactOf(a, b.username))!;
    for (const state of ['request', 'blocked'] as const) {
      await a.store.batch([put(keys.contact(b.username), { ...rec, state } satisfies ContactRecord)]);
      await b.client.markRead(a.username, await last(b, a.username));
      await idle(b);
      await new Promise((r) => setTimeout(r, 250));
      expect(await statusOf(a, b.username, 'three')).toBe('sent');
      await b.store.batch([put(keys.contact(a.username), (({ receiptedUpTo: _r, ...rest }) => rest)((await contactOf(b, a.username))!))]);
    }
    // And alice reading a request or blocked name's messages sends it nothing.
    const c = world.newClient('rbc', { shareProfileKey: true });
    await world.signUp(c);
    await start(c);
    await c.client.send(a.username, 'hi alice');
    await expect.poll(async () => (await a.client.requests.list()).length, WAIT).toBe(1);
    await idle(c);
    const mark = postsTo(a, c.username);
    await a.client.markRead(c.username, await last(a, c.username));
    expect((await outboxOf(a)).filter((e) => e.kind === 'read' && e.to === c.username)).toEqual([]);
    await a.client.requests.accept(c.username);
    await idle(a);
    // Accepting sends the profile key but no receipt for what was read while it was a request.
    expect((await outboxOf(a)).filter((e) => e.kind === 'read')).toEqual([]);
    expect(await a.client.markRead(c.username, await last(a, c.username))).toBeUndefined();
    expect((await outboxOf(a)).filter((e) => e.kind === 'read' && e.to === c.username)).toEqual([]);
    await new Promise((r) => setTimeout(r, 250));
    expect(postsTo(a, c.username)).toBeGreaterThanOrEqual(mark);
    expect((await msgs(a, c.username)).every((m: Message) => m.status !== 'read')).toBe(true);
  });

  it('accepting a request counts its messages as covered: no receipt follows, on this device or another', async () => {
    const b = world.newClient('rab', { shareProfileKey: true });
    const a1 = world.newClient('raa', { shareProfileKey: true });
    await world.signUp(a1);
    await world.signUp(b);
    const a2 = await world.addDevice(a1);
    await start(a1);
    await start(a2);
    await start(b);
    await b.client.send(a1.username, 'request one');
    await b.client.send(a1.username, 'request two');
    await expect.poll(async () => (await msgs(a1, b.username)).length, WAIT).toBe(2);
    await expect.poll(async () => (await msgs(a2, b.username)).length, WAIT).toBe(2);
    await idle(b);
    await a1.client.requests.accept(b.username);
    await idle(a1);
    await expect.poll(async () => (await contactOf(a2, b.username))?.state, WAIT).toBe('trusted');
    await a1.client.markRead(b.username, await last(a1, b.username));
    await a2.client.markRead(b.username, await last(a2, b.username));
    await new Promise((r) => setTimeout(r, 250));
    expect((await outboxOf(a1)).filter((e) => e.kind === 'read' && e.to === b.username)).toEqual([]);
    expect((await outboxOf(a2)).filter((e) => e.kind === 'read' && e.to === b.username)).toEqual([]);
    expect((await msgs(b, a1.username)).every((m: Message) => m.status !== 'read')).toBe(true);
    // A message that arrives after the acceptance is receipted as usual.
    await b.client.send(a1.username, 'after');
    await expect.poll(async () => (await msgs(a1, b.username)).length, WAIT).toBe(3);
    await a1.client.markRead(b.username, await last(a1, b.username));
    await expect.poll(async () => (await msgs(b, a1.username)).filter((m: Message) => m.status === 'read').length, WAIT).toBe(1);
  });

  it('a receipt queued while it was unsent is dropped when receipts are switched off before it goes out', async () => {
    const { a, b } = await chat('rd');
    b.transport.onRequest((r) => r.method === 'POST' && r.path.includes(`/messages/${a.username}`), 'fail-before', 1);
    await b.client.markRead(a.username, await last(b, a.username));
    await expect.poll(async () => (await outboxOf(b)).filter((e) => e.kind === 'read' && e.to === a.username).length, WAIT).toBe(1);
    await b.client.settings.set({ readReceipts: false });
    b.clock.advance(10 * 60_000);
    b.outbox.wake();
    await expect.poll(async () => (await outboxOf(b)).filter((e) => e.kind === 'read' && e.to === a.username).length, WAIT).toBe(0);
    await new Promise((r) => setTimeout(r, 300));
    expect(await statusOf(a, b.username, 'three')).toBe('sent');
  });

  it('a receipt naming unknown ids changes nothing', async () => {
    const { a, b } = await chat('ru');
    let events = 0;
    a.client.on('read', () => events++);
    await queueRead(b, a.username, [toBase64Url(randomBytes(16))]);
    await idle(b);
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toBe(0);
    expect(await statusOf(a, b.username, 'three')).toBe('sent');
  });
});

describe('own-device read sync', () => {
  async function two(name: string): Promise<{ a1: TestClient; a2: TestClient; b: TestClient }> {
    const a1 = world.newClient(`${name}a`, { shareProfileKey: true });
    const b = world.newClient(`${name}b`, { shareProfileKey: true });
    await world.signUp(a1);
    await world.signUp(b);
    const a2 = await world.addDevice(a1);
    await start(a1);
    await start(a2);
    await start(b);
    await a1.client.send(b.username, 'hello');
    await expect.poll(async () => (await b.client.requests.list()).length, WAIT).toBe(1);
    await b.client.requests.accept(a1.username);
    await b.client.send(a1.username, 'reply');
    await expect.poll(async () => (await msgs(a1, b.username)).length, WAIT).toBe(2);
    await expect.poll(async () => (await msgs(a2, b.username)).length, WAIT).toBe(2);
    await idle(a1);
    await idle(b);
    return { a1, a2, b };
  }

  it('the other device reports readElsewhere with the message id and time', async () => {
    const { a1, a2, b } = await two('sy');
    const events: ClientEvents['readElsewhere'][] = [];
    a2.client.on('readElsewhere', (e) => events.push(e));
    const upTo = await last(a1, b.username);
    await a1.client.markRead(b.username, upTo);
    await expect.poll(() => events.length, WAIT).toBe(1);
    const there = await last(a2, b.username);
    expect(events[0]).toEqual({ username: b.username, id: upTo.id, at: there.at });
    // a2 knows it is covered: its own markRead of the same message sends nothing.
    await a2.client.markRead(b.username, there);
    expect((await outboxOf(a2)).filter((e) => e.kind === 'read' && e.to === b.username)).toEqual([]);
  });

  it('a synced read for a message this device lacks reports the sync\'s time', async () => {
    const { a1, a2, b } = await two('sl');
    const events: ClientEvents['readElsewhere'][] = [];
    a2.client.on('readElsewhere', (e) => events.push(e));
    const upTo = await last(a1, b.username);
    const there = await last(a2, b.username);
    await a2.store.batch([{ type: 'del', key: keys.message(b.username, there.at, there.id) }]);
    await a1.client.markRead(b.username, upTo);
    await expect.poll(() => events.length, WAIT).toBe(1);
    expect(events[0]).toEqual({ username: b.username, id: upTo.id, at: upTo.at });
    const rec = await readJson<MessageRecord>(a2.store, keys.message(b.username, there.at, there.id));
    expect(rec).toBeUndefined();
  });

  it('is sent whatever the receipts switch says', async () => {
    const { a1, a2, b } = await two('ss');
    await a1.client.settings.set({ readReceipts: false });
    await expect.poll(async () => (await a2.client.settings.get()).readReceipts, WAIT).toBe(false);
    const events: ClientEvents['readElsewhere'][] = [];
    a2.client.on('readElsewhere', (e) => events.push(e));
    await a1.client.markRead(b.username, await last(a1, b.username));
    await expect.poll(() => events.length, WAIT).toBe(1);
  });
});
