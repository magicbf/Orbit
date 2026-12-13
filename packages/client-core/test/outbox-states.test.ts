import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TIMING } from '../src/constants';
import { OrbitError } from '../src/errors';
import { keys, listJson, type OutboxRecord } from '../src/state';
import type { ClientEvents, StoreOp, TransportResponse } from '../src/types';
import type { LogEntry } from './helpers/controlled-transport';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
/** Clients started by a test; stopped after it. */
const started: TestClient[] = [];
/** Every recorder of the current test: none may have seen `undecryptable`. */
const recorders: Recorded[] = [];

const unlimited = 1_000_000;

beforeAll(async () => {
  const base = testConfig();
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
  recorderOf.clear();
});

afterAll(async () => {
  await world.close();
});

interface Recorded {
  states: ClientEvents['connection']['state'][];
  message: ClientEvents['message'][];
  sent: ClientEvents['sent'][];
  undecryptable: ClientEvents['undecryptable'][];
  rateLimited: ClientEvents['rateLimited'][];
  signedOut: number;
}

function listen(c: TestClient): Recorded {
  const r: Recorded = { states: [], message: [], sent: [], undecryptable: [], rateLimited: [], signedOut: 0 };
  c.client.on('connection', (e) => r.states.push(e.state));
  c.client.on('message', (e) => r.message.push(e));
  c.client.on('sent', (e) => r.sent.push(e));
  c.client.on('undecryptable', (e) => r.undecryptable.push(e));
  c.client.on('rateLimited', (e) => r.rateLimited.push(e));
  c.client.on('signedOut', () => (r.signedOut += 1));
  recorders.push(r);
  recorderOf.set(c, r);
  return r;
}

async function start(c: TestClient, r: Recorded): Promise<void> {
  started.push(c);
  await c.client.start();
  await expect.poll(() => r.states.at(-1), WAIT).toBe('online');
}

interface Pair {
  a: TestClient;
  b: TestClient;
  ra: Recorded;
  rb: Recorded;
}

async function pair(w: World = world, o: { start?: boolean } = {}): Promise<Pair> {
  const a = w.newClient('a');
  await w.signUp(a);
  const b = w.newClient('b');
  await w.signUp(b);
  const ra = listen(a);
  const rb = listen(b);
  if (o.start !== false) {
    await start(a, ra);
    await start(b, rb);
  }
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
const isDevices = (r: { method: string; path: string }) => r.method === 'GET' && r.path === '/v1/devices';

function posts(c: TestClient, to: string): LogEntry[] {
  return c.transport.log.filter(isPost(to));
}

async function bodies(c: TestClient, conversation: string): Promise<string[]> {
  return (await c.client.messages(conversation, { limit: 500 })).map((m) => m.body);
}

async function outbox(c: TestClient): Promise<OutboxRecord[]> {
  return (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value);
}

async function statusOf(c: TestClient, conversation: string, id: string): Promise<string | undefined> {
  return (await c.client.messages(conversation, { limit: 500 })).find((m) => m.id === id)?.status;
}

/** The recorder of each client, so a timer count can allow for the connection's own timer. */
const recorderOf = new Map<TestClient, Recorded>();

/** Timers that are not the outbox's: while online, the connection keeps its prekey upkeep timer; a pending backup upload its debounce. */
function connectionTimers(c: TestClient): number {
  return (recorderOf.get(c)?.states.at(-1) === 'online' ? 1 : 0) + (c.core.backupTimerArmed?.() === true ? 1 : 0);
}

/** The loop has finished its pass and armed its retry timer. */
async function armed(c: TestClient): Promise<void> {
  await expect.poll(() => c.clock.pendingTimers() - connectionTimers(c), WAIT).toBe(1);
}

/** A message to `to` that has been delivered (so the contact's devices and sessions are cached). */
async function warmUp(p: Pair): Promise<void> {
  await p.a.client.send(p.b.username, 'warm up');
  await expect.poll(() => bodies(p.b, p.a.username), WAIT).toEqual(['warm up']);
  await expect.poll(() => outbox(p.a), WAIT).toEqual([]);
}

const reply = (status: number, error?: string, retryAfterSeconds?: number): { respond: TransportResponse } => ({
  respond: { status, body: error === undefined ? {} : { error }, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) },
});

describe('outbox states', () => {
  it('network failure backoff', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isPost(b.username), 'fail-before', 10);
    const { id } = await a.client.send(b.username, 'patience');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await armed(a);
    expect((await outbox(a))[0]).toMatchObject({ attempts: 1, reason: 'network' });

    const expected = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000, 300_000];
    for (let i = 0; i < expected.length; i++) {
      const delay = expected[i]!;
      await a.clock.advance(delay - 1);
      await settle(50);
      expect(posts(a, b.username)).toHaveLength(i + 1);
      await a.clock.advance(1);
      await expect.poll(() => posts(a, b.username).length, WAIT).toBe(i + 2);
      if (i < expected.length - 1) {
        await armed(a);
        expect((await outbox(a))[0]).toMatchObject({ attempts: i + 2, reason: 'network' });
        expect(await statusOf(a, b.username, id)).toBe('queued');
      }
    }
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['patience']);
    // One event for the first failure (the reason never changed afterwards), one for success.
    expect(ra.sent).toEqual([
      { id, conversation: b.username, status: 'queued', reason: 'network' },
      { id, conversation: b.username, status: 'sent' },
    ]);
    expect((await a.client.messages(b.username))[0]).not.toHaveProperty('reason');

    // The success reset the attempts: the next failure waits 5 s again.
    a.transport.onRequest(isPost(b.username), 'fail-before');
    const second = await a.client.send(b.username, 'again');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(12);
    await armed(a);
    expect((await outbox(a))[0]).toMatchObject({ attempts: 1 });
    await a.clock.advance(4_999);
    await settle(50);
    expect(posts(a, b.username)).toHaveLength(12);
    await a.clock.advance(1);
    await expect.poll(() => statusOf(a, b.username, second.id), WAIT).toBe('sent');
  });

  it('5xx and busy', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isPost(b.username), reply(500, 'internal'));
    a.transport.onRequest(isPost(b.username), reply(503, 'busy'));
    const { id } = await a.client.send(b.username, 'eventually');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await armed(a);
    // A queued message cannot be retried by hand.
    await rejectsWith(a.client.retry(id), 'invalid_state');
    await a.clock.advance(5_000);
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(2);
    await armed(a);
    await a.clock.advance(9_999);
    await settle(50);
    expect(posts(a, b.username)).toHaveLength(2);
    await a.clock.advance(1);
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    expect(posts(a, b.username).map((p) => p.status)).toEqual([500, 503, 204]);
    expect(ra.sent).toEqual([
      { id, conversation: b.username, status: 'queued', reason: 'server' },
      { id, conversation: b.username, status: 'queued', reason: 'busy' },
      { id, conversation: b.username, status: 'sent' },
    ]);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['eventually']);
  });

  it('429', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isPost(b.username), reply(429, 'rate_limited', 120));
    const { id } = await a.client.send(b.username, 'slow down');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await armed(a);
    expect(ra.rateLimited).toEqual([{ retryAfterSeconds: 120 }]);
    expect(await a.client.messages(b.username)).toMatchObject([{ id, status: 'queued', reason: 'rate_limited' }]);
    // A wake meanwhile (another send) starts no request while the loop is paused.
    a.outbox.wake();
    await a.clock.advance(119_999);
    await settle();
    expect(posts(a, b.username)).toHaveLength(1);
    await a.clock.advance(1);
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    expect(posts(a, b.username)).toHaveLength(2);
    expect(ra.rateLimited).toHaveLength(1);
  });

  it('429 from the real server limit', async () => {
    const limited = await createWorld({ limits: { ...testConfig().limits, signupPerHour: unlimited, sendsPerAccountPerMinute: 3 } });
    try {
      const { a, b, ra } = await pair(limited);
      const texts = ['m1', 'm2', 'm3', 'm4', 'm5'];
      for (const t of texts) await a.client.send(b.username, t);
      await expect.poll(() => posts(a, b.username).filter((p) => p.status === 429).length, WAIT).toBe(1);
      await armed(a);
      await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['m1', 'm2', 'm3']);
      expect(posts(a, b.username).map((p) => p.status)).toEqual([204, 204, 204, 429]);
      expect(ra.rateLimited).toEqual([{ retryAfterSeconds: 60 }]);
      expect((await a.client.messages(b.username)).map((m) => m.status)).toEqual(['sent', 'sent', 'sent', 'queued', 'queued']);

      limited.serverClock.advance(60_000);
      await a.clock.advance(60_000);
      await expect.poll(() => bodies(b, a.username), WAIT).toEqual(texts);
      await expect.poll(async () => (await a.client.messages(b.username)).map((m) => m.status), WAIT).toEqual(texts.map(() => 'sent'));
      expect(posts(a, b.username).map((p) => p.status)).toEqual([204, 204, 204, 429, 204, 204]);
    } finally {
      for (const c of started.splice(0)) await c.client.stop();
      await limited.close();
    }
  });

  it('queue_full', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isPost(b.username), reply(429, 'queue_full'));
    const { id } = await a.client.send(b.username, 'full');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await armed(a);
    expect((await outbox(a))[0]).toMatchObject({ attempts: 1, reason: 'queue_full' });
    await a.clock.advance(TIMING.outboxRetryBaseMs);
    await settle();
    expect(posts(a, b.username)).toHaveLength(1);
    await a.clock.advance(TIMING.queueFullMinWaitMs - TIMING.outboxRetryBaseMs - 1);
    await settle(50);
    expect(posts(a, b.username)).toHaveLength(1);
    expect(await statusOf(a, b.username, id)).toBe('queued');
    await a.clock.advance(1);
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    expect(ra.sent.map((e) => [e.status, e.reason])).toEqual([
      ['queued', 'queue_full'],
      ['sent', undefined],
    ]);
    expect(ra.rateLimited).toEqual([]);
  });

  it('404', async () => {
    const { a, ra } = await pair(world, { start: false });
    await start(a, ra);
    const ghost = world.newClient('ghost');
    const { id } = await a.client.send(ghost.username, 'anyone there?');
    await expect.poll(() => ra.sent, WAIT).toEqual([{ id, conversation: ghost.username, status: 'failed', reason: 'unknown_recipient' }]);
    expect(await a.client.messages(ghost.username)).toMatchObject([{ id, status: 'failed', reason: 'unknown_recipient' }]);
    expect(await outbox(a)).toHaveLength(1);
    const requests = a.transport.log.length;
    await a.clock.advance(3_600_000);
    a.outbox.wake();
    await settle();
    expect(a.transport.log.length).toBe(requests);
    // No outbox timer; the connection's upkeep timer only.
    expect(ra.states.at(-1)).toBe('online');
    expect(a.clock.pendingTimers()).toBe(1);

    // Once the user exists, a retry delivers it.
    await world.signUp(ghost);
    const rg = listen(ghost);
    await start(ghost, rg);
    await a.client.retry(id);
    await expect.poll(() => bodies(ghost, a.username), WAIT).toEqual(['anyone there?']);
    await expect.poll(() => statusOf(a, ghost.username, id), WAIT).toBe('sent');
    expect(ra.sent.slice(1)).toEqual([
      { id, conversation: ghost.username, status: 'queued' },
      { id, conversation: ghost.username, status: 'sent' },
    ]);
    // Neither a sent nor an unknown message can be retried.
    await rejectsWith(a.client.retry(id), 'invalid_state');
    await rejectsWith(a.client.retry('nonexistent'), 'invalid_state');
  });

  it('a failed message holds no later message to the same user back', async () => {
    const { a, ra } = await pair(world, { start: false });
    const ghost = world.newClient('ghost');
    // Queued while stopped, so that one pass finds both.
    const one = await a.client.send(ghost.username, 'one');
    const two = await a.client.send(ghost.username, 'two');
    await start(a, ra);
    await expect.poll(async () => (await a.client.messages(ghost.username)).map((m) => [m.id, m.status, m.reason]), WAIT).toEqual([
      [one.id, 'failed', 'unknown_recipient'],
      [two.id, 'failed', 'unknown_recipient'],
    ]);
    expect(a.transport.log.filter(isBundle(ghost.username))).toHaveLength(2);
  });

  it('400/413', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isPost(b.username), reply(400, 'invalid_request'));
    const { id } = await a.client.send(b.username, 'refused once');
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('failed');
    expect(await a.client.messages(b.username)).toMatchObject([{ id, status: 'failed', reason: 'rejected' }]);
    await a.clock.advance(600_000);
    await settle();
    expect(posts(a, b.username)).toHaveLength(1);
    const [entry] = await outbox(a);
    const stored = entry!.legs[0]!.envelopes;
    expect(stored).toHaveLength(1);

    a.transport.onRequest(isPost(b.username), reply(413, 'too_large'));
    await a.client.retry(id);
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(2);
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('failed');
    await a.client.retry(id);
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    // Every attempt carried the same stored envelope.
    for (const p of posts(a, b.username)) expect((p.body as { messages: unknown }).messages).toEqual(stored);
    expect(ra.sent.map((e) => [e.status, e.reason])).toEqual([
      ['failed', 'rejected'],
      ['queued', undefined],
      ['failed', 'rejected'],
      ['queued', undefined],
      ['sent', undefined],
    ]);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['refused once']);
  });

  it('discard', async () => {
    const p = await pair();
    const { a, b, ra } = p;
    await warmUp(p);
    const conversation = async () => (await a.client.conversations()).find((c) => c.username === b.username);

    // A queued message waiting for its retry.
    a.transport.onRequest(isPost(b.username), 'fail-before');
    const queued = await a.client.send(b.username, 'never mind');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(2);
    await armed(a);
    expect((await conversation())?.last?.id).toBe(queued.id);
    const events = ra.sent.length;
    await a.client.discard(queued.id);
    expect(await bodies(a, b.username)).toEqual(['warm up']);
    expect(await a.store.list('outbox/')).toEqual([]);
    expect((await conversation())?.last?.body).toBe('warm up');
    await a.clock.advance(600_000);
    await settle();
    expect(posts(a, b.username)).toHaveLength(2);
    await rejectsWith(a.client.discard(queued.id), 'invalid_state');

    // A failed one.
    a.transport.onRequest(isPost(b.username), reply(400, 'invalid_request'));
    const failed = await a.client.send(b.username, 'bad');
    await expect.poll(() => statusOf(a, b.username, failed.id), WAIT).toBe('failed');
    const failedEvents = ra.sent.length;
    await a.client.discard(failed.id);
    expect(await bodies(a, b.username)).toEqual(['warm up']);
    expect(await a.store.list('outbox/')).toEqual([]);
    expect(ra.sent.length).toBe(failedEvents);
    expect(failedEvents).toBe(events + 1);

    // A sent one stays.
    const sent = (await a.client.messages(b.username))[0]!;
    await rejectsWith(a.client.discard(sent.id), 'invalid_state');
    await rejectsWith(a.client.discard('nonexistent'), 'invalid_state');
    expect(await bodies(a, b.username)).toEqual(['warm up']);
    expect(await bodies(b, a.username)).toEqual(['warm up']);
  });

  it('unauthorized', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isPost(b.username), reply(401, 'invalid_credentials'));
    const { id } = await a.client.send(b.username, 'revoked');
    await expect.poll(() => ra.signedOut, WAIT).toBe(1);
    expect(await a.client.messages(b.username)).toMatchObject([{ id, status: 'queued' }]);
    expect(await outbox(a)).toMatchObject([{ id, attempts: 0 }]);
    expect(ra.sent).toEqual([]);
    expect((await a.client.account.status()).state).toBe('signed_out');
    const requests = a.transport.log.length;
    await settle();
    expect(a.transport.log.length).toBe(requests);
    expect(a.clock.pendingTimers()).toBe(0);
  });

  it('stale ×3', async () => {
    const p = await pair();
    const { a, b, ra } = p;
    await warmUp(p);
    a.transport.onRequest(isPost(b.username), reply(409, 'stale_device_list'), 3);
    const log = a.transport.log.length;
    const { id } = await a.client.send(b.username, 'stale');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(4);
    await armed(a);
    await settle();
    const window = a.transport.log.slice(log);
    expect(window.filter(isPost(b.username)).map((e) => e.status)).toEqual([409, 409, 409]);
    expect(window.filter(isBundle(b.username))).toHaveLength(2);
    expect(await a.client.messages(b.username)).toMatchObject([{}, { id, status: 'queued', reason: 'stale_device_list' }]);
    expect((await outbox(a))[0]).toMatchObject({ attempts: 1, reason: 'stale_device_list' });
    expect(ra.sent.filter((e) => e.id === id)).toEqual([{ id, conversation: b.username, status: 'queued', reason: 'stale_device_list' }]);

    // A plain wake does not spend the backoff.
    a.outbox.wake();
    await settle();
    expect(a.transport.log.length).toBe(log + window.length);
    await a.clock.advance(TIMING.outboxRetryBaseMs);
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    expect(a.transport.log.slice(log).filter(isPost(b.username)).map((e) => e.status)).toEqual([409, 409, 409, 204]);
    expect(a.transport.log.slice(log).filter(isBundle(b.username))).toHaveLength(2);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['warm up', 'stale']);
  });

  it('ordering', async () => {
    const p = await pair();
    const { a, b } = p;
    await warmUp(p);
    const c = world.newClient('c');
    await world.signUp(c);
    const rc = listen(c);
    await start(c, rc);

    a.transport.onRequest(isPost(b.username), 'fail-before', 3);
    const first = await a.client.send(b.username, 'first');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(2);
    await armed(a);
    await a.clock.advance(5_000);
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(3);
    await armed(a);

    const second = await a.client.send(b.username, 'second');
    const toC = await a.client.send(c.username, 'to c');
    await expect.poll(() => bodies(c, a.username), WAIT).toEqual(['to c']);
    await expect.poll(() => statusOf(a, c.username, toC.id), WAIT).toBe('sent');
    await settle();
    expect(posts(a, b.username)).toHaveLength(3);
    expect(await statusOf(a, b.username, second.id)).toBe('queued');
    await armed(a);

    await a.clock.advance(10_000);
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(4);
    await armed(a);
    await settle();
    expect(await statusOf(a, b.username, second.id)).toBe('queued');
    expect(await statusOf(a, b.username, first.id)).toBe('queued');

    await a.clock.advance(20_000);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['warm up', 'first', 'second']);
    await expect.poll(() => statusOf(a, b.username, second.id), WAIT).toBe('sent');
    expect(posts(a, b.username).map((e) => e.status)).toEqual([204, undefined, undefined, undefined, 204, 204]);
    expect(p.rb.message.map((e) => e.message.body)).toEqual(['warm up', 'first', 'second']);
  });

  it('stop cancels timers', async () => {
    const { a, b, ra } = await pair();
    // A server error, not a network failure: the reconnect after `start()` would end a network delay at once.
    a.transport.onRequest(isPost(b.username), reply(500, 'internal'));
    const { id } = await a.client.send(b.username, 'later');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await armed(a);
    await a.client.stop();
    started.splice(started.indexOf(a), 1);
    expect(a.clock.pendingTimers()).toBe(0);

    await a.clock.advance(2_000);
    await start(a, ra);
    await armed(a);
    await a.clock.advance(2_999);
    await settle();
    expect(posts(a, b.username)).toHaveLength(1);
    await a.clock.advance(1);
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    expect(posts(a, b.username)).toHaveLength(2);
  });

  it('reconnect resumes network-delayed entries', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isPost(b.username), 'fail-before', 6);
    const { id } = await a.client.send(b.username, 'after the outage');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await armed(a);
    for (const [i, delay] of [5_000, 10_000, 20_000, 40_000, 80_000].entries()) {
      await a.clock.advance(delay);
      await expect.poll(() => posts(a, b.username).length, WAIT).toBe(i + 2);
      await armed(a);
    }
    // Six failures: the next attempt is 160 s away.
    const [entry] = await outbox(a);
    expect(entry).toMatchObject({ attempts: 6, reason: 'network', nextAttemptAt: a.clock.now() + 160_000 });

    a.transport.dropSocket();
    await expect.poll(() => ra.states.at(-1), WAIT).not.toBe('online');
    // Only the reconnect delay (at most 1.2 s) passes on the clock.
    await a.clock.advance(1_200);
    await expect.poll(() => ra.states.at(-1), WAIT).toBe('online');
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    expect(posts(a, b.username)).toHaveLength(7);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['after the outage']);
  });

  it('reconnect leaves other delays alone and keeps the attempts', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isPost(b.username), reply(429, 'queue_full'));
    const full = await a.client.send(b.username, 'queue full');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await armed(a);
    a.transport.dropSocket();
    await a.clock.advance(1_200);
    await expect.poll(() => ra.states.at(-1), WAIT).toBe('online');
    await settle();
    expect(posts(a, b.username)).toHaveLength(1);
    expect((await outbox(a))[0]).toMatchObject({ attempts: 1, reason: 'queue_full' });
    await a.clock.advance(TIMING.queueFullMinWaitMs);
    await expect.poll(() => statusOf(a, b.username, full.id), WAIT).toBe('sent');

    // A network-delayed entry made due by a reconnect that fails again grows its backoff.
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    a.transport.onRequest(isPost(b.username), 'fail-before', 3);
    const net = await a.client.send(b.username, 'network');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(3);
    await armed(a);
    a.transport.dropSocket();
    await a.clock.advance(1_200);
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(4);
    await armed(a);
    expect((await outbox(a))[0]).toMatchObject({ attempts: 2, nextAttemptAt: a.clock.now() + 10_000 });
    await a.clock.advance(10_000);
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(5);
    await armed(a);
    await a.clock.advance(20_000);
    await expect.poll(() => statusOf(a, b.username, net.id), WAIT).toBe('sent');
  });

  it('own-device copies go after every main delivery of a pass', async () => {
    const { a, b, ra } = await pair(world, { start: false });
    const sent = ['one', 'two', 'three'];
    // Queued while stopped, so that one pass finds all three.
    for (const t of sent) await a.client.send(b.username, t);
    const log = a.transport.log.length;
    await start(a, ra);
    await expect.poll(async () => (await a.client.messages(b.username)).every((m) => m.status === 'sent'), WAIT).toBe(true);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    const window = a.transport.log.slice(log);
    const lastMain = window.map((e) => isPost(b.username)(e)).lastIndexOf(true);
    const firstDevices = window.findIndex(isDevices);
    expect(window.filter(isPost(b.username))).toHaveLength(3);
    expect(firstDevices).toBeGreaterThan(lastMain);
  });

  it('a failed sync copy changes neither the message nor the main deliveries', async () => {
    const { a, b, ra } = await pair();
    a.transport.onRequest(isDevices, 'fail-before');
    const { id } = await a.client.send(b.username, 'main first');
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    await expect.poll(() => a.transport.log.filter(isDevices).length, WAIT).toBe(1);
    await armed(a);
    expect((await outbox(a))[0]).toMatchObject({ attempts: 1 });
    const next = await a.client.send(b.username, 'not held back');
    await expect.poll(() => statusOf(a, b.username, next.id), WAIT).toBe('sent');
    expect(ra.sent.filter((e) => e.id === id)).toEqual([{ id, conversation: b.username, status: 'sent' }]);
    await a.clock.advance(5_000);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
  });

  it('a failed store batch schedules a retry', async () => {
    const { a, b } = await pair();
    const marksSent = (ops: StoreOp[]): boolean =>
      ops.some((o) => o.type === 'put' && o.key.startsWith('message/') && (JSON.parse(o.value) as { status: string }).status === 'sent');
    a.store.failBatch(marksSent);
    const { id } = await a.client.send(b.username, 'written later');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await armed(a);
    expect(await statusOf(a, b.username, id)).toBe('queued');
    await a.clock.advance(TIMING.outboxRetryBaseMs);
    await expect.poll(() => statusOf(a, b.username, id), WAIT).toBe('sent');
    expect(posts(a, b.username)).toHaveLength(2);
    await expect.poll(() => world.queued(b), WAIT).toEqual([]);
    expect(await bodies(b, a.username)).toEqual(['written later']);
  });
});
