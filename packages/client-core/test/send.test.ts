import {
  fromBase64Url,
  generateIdentityKeyPair,
  generateSignedPreKey,
  MessageType,
  openSealedSender,
  signDeviceList,
  toBase64Url,
} from '@orbit/crypto';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { storedIdentity } from '../src/prekeys';
import { keys, listJson, loadAccount, type OutboxRecord } from '../src/state';
import type { ClientEvents, StoreOp } from '../src/types';
import type { LogEntry } from './helpers/controlled-transport';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
/** Clients started by a test; stopped after it. */
const started: TestClient[] = [];
/** Every recorder of the current test: none may have seen `undecryptable`. */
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
  // No counter reuse: nothing any client received in a test was undecryptable.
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

/** A and B signed up; started unless `o.start === false`. */
async function pair(o: { start?: boolean } = {}): Promise<Pair> {
  const a = await signedUp('a');
  const b = await signedUp('b');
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

interface SendBody {
  deviceListVersion: number;
  messages: { deviceId: number; envelope: string }[];
}

function posts(c: TestClient, to: string): (LogEntry & { body: SendBody })[] {
  return c.transport.log.filter(isPost(to)) as (LogEntry & { body: SendBody })[];
}

function bundleFetches(c: TestClient, of: string): LogEntry[] {
  return c.transport.log.filter(isBundle(of));
}

async function bodies(c: TestClient, conversation: string): Promise<string[]> {
  return (await c.client.messages(conversation, { limit: 500 })).map((m) => m.body);
}

async function outbox(c: TestClient): Promise<OutboxRecord[]> {
  return (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value);
}

async function deviceId(c: TestClient): Promise<number> {
  const id = (await loadAccount(c.store))?.deviceId;
  if (typeof id !== 'number') throw new Error('not signed in');
  return id;
}

/** The sealed-sender content of a posted envelope, opened with `c`'s identity. */
async function open(c: TestClient, envelope: string): Promise<ReturnType<typeof openSealedSender>> {
  const a = await loadAccount(c.store);
  if (a === undefined) throw new Error('no account');
  return openSealedSender(storedIdentity(a.identityPrivateKey), fromBase64Url(envelope));
}

const putsPrefix = (ops: StoreOp[], prefix: string): boolean => ops.some((o) => o.type === 'put' && o.key.startsWith(prefix));
const marksSent = (ops: StoreOp[]): boolean =>
  ops.some((o) => o.type === 'put' && o.key.startsWith('message/') && (JSON.parse(o.value) as { status: string }).status === 'sent');

describe('send', () => {
  it('first contact both ways', async () => {
    const { a, b, ra, rb } = await pair();
    const { id } = await a.client.send(b.username, 'hi');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['hi']);
    const inB = await b.client.messages(a.username);
    expect(inB).toMatchObject([{ id, direction: 'in', status: 'received', body: 'hi' }]);
    await expect.poll(async () => (await a.client.messages(b.username)).map((m) => m.status), WAIT).toEqual(['sent']);
    expect(await a.client.messages(b.username)).toMatchObject([{ id, direction: 'out', body: 'hi' }]);
    expect(ra.sent).toEqual([{ id, conversation: b.username, status: 'sent' }]);
    expect(ra.message).toEqual([]);

    const reply = await b.client.send(a.username, 'hello back');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['hi', 'hello back']);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['hi', 'hello back']);
    expect((await a.client.messages(b.username))[1]).toMatchObject({ id: reply.id, direction: 'in' });
    expect(rb.message.map((e) => e.message.body)).toEqual(['hi']);
    expect(ra.message.map((e) => e.message.body)).toEqual(['hello back']);

    await a.client.send(b.username, 'third');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['hi', 'hello back', 'third']);
    const sent = posts(a, b.username).filter((p) => p.status === 204);
    expect(sent).toHaveLength(2);
    const types = await Promise.all(sent.map(async (p) => (await open(b, p.body.messages[0]!.envelope)).type));
    expect(types).toEqual([MessageType.PreKey, MessageType.Normal]);
    const replyPosts = posts(b, a.username);
    expect((await open(a, replyPosts[0]!.body.messages[0]!.envelope)).type).toBe(MessageType.Normal);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    await expect.poll(() => outbox(b), WAIT).toEqual([]);
  });

  it('send returns before delivery', async () => {
    const { a, b } = await pair();
    a.transport.onRequest(isPost(b.username), 'fail-before', 100);
    const before = a.store.batches.length;
    const { id } = await a.client.send(b.username, 'waiting');
    expect(id).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
    expect(await a.client.messages(b.username)).toMatchObject([{ id, status: 'queued', direction: 'out', body: 'waiting' }]);
    const first = a.store.batches[before]!;
    expect(putsPrefix(first, 'message/')).toBe(true);
    expect(putsPrefix(first, 'outbox/')).toBe(true);
    expect(putsPrefix(first, 'contact/')).toBe(true);
    const [entry] = await outbox(a);
    expect(entry).toMatchObject({ id, to: b.username, legs: [{ target: b.username, done: false }] });
    await expect.poll(() => posts(a, b.username).length, WAIT).toBeGreaterThan(0);
    await settle();
    expect((await a.client.messages(b.username))[0]!.status).toBe('queued');
    expect(await bodies(b, a.username)).toEqual([]);
  });

  it('validation (Review Focus 4)', async () => {
    const { a, b } = await pair();
    const upper = b.username.toUpperCase();
    await a.client.send(upper, 'to upper');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['to upper']);
    expect(await a.client.messages(b.username)).toEqual(await a.client.messages(upper));
    expect((await a.client.messages(b.username))[0]!.conversation).toBe(b.username);

    await settle();
    const logBefore = a.transport.log.length;
    const storeBefore = await a.store.snapshot();
    const bad: [string, string][] = [
      ['b!', 'x'],
      ['ab', 'x'],
      [a.username, 'x'],
      [a.username.toUpperCase(), 'x'],
      [b.username, ''],
      [b.username, 'x'.repeat(8001)],
      [b.username, 'a\uD800'],
      [b.username, '\uDC00b'],
    ];
    for (const [to, text] of bad) await rejectsWith(a.client.send(to, text), 'invalid_request');
    await rejectsWith(a.client.send(b.username, 42 as unknown as string), 'invalid_request');
    await settle();
    expect(a.transport.log.length).toBe(logBefore);
    expect(await a.store.snapshot()).toEqual(storeBefore);

    const long = 'x'.repeat(8000);
    const emoji = '\u{1F600}'.repeat(2000);
    expect(emoji.length).toBe(4000);
    await a.client.send(b.username, long);
    await a.client.send(b.username, emoji);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['to upper', long, emoji]);
  });

  it('not signed in', async () => {
    const c = world.newClient('nobody');
    await c.client.init();
    await rejectsWith(c.client.send('someone', 'x'), 'not_signed_in');
    expect(c.transport.log).toEqual([]);
  });

  it('one batch before POST', async () => {
    const { a, b } = await pair();
    let batchesAtPost = -1;
    a.transport.onRequest(isPost(b.username), (res) => {
      batchesAtPost = a.store.batches.length;
      return res;
    });
    await a.client.send(b.username, 'atomic');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['atomic']);
    const [post] = posts(a, b.username);
    const last = a.store.batches[batchesAtPost - 1]!;
    expect(putsPrefix(last, `session/${b.username}/`)).toBe(true);
    const ob = last.find((o) => o.type === 'put' && o.key.startsWith('outbox/'));
    expect(ob).toBeDefined();
    const stored = JSON.parse((ob as { value: string }).value) as OutboxRecord;
    expect(stored.legs[0]!.envelopes).toEqual(post!.body.messages);
    expect(stored.legs[0]!.version).toBe(post!.body.deviceListVersion);
  });

  it('lost reply (Review Focus 1)', async () => {
    const { a, b, rb } = await pair({ start: false });
    await start(a, listen(a));
    a.transport.onRequest(isPost(b.username), 'fail-after');
    const { id } = await a.client.send(b.username, 'lost');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await settle();
    expect((await a.client.messages(b.username))[0]!.status).toBe('queued');
    expect(await world.queued(b)).toHaveLength(1);

    // The retry timer (5 s after the network failure) sends it again.
    await a.clock.advance(5_000);
    await expect.poll(async () => (await a.client.messages(b.username))[0]!.status, WAIT).toBe('sent');
    const [p1, p2] = posts(a, b.username);
    expect(JSON.stringify(p2!.body)).toBe(JSON.stringify(p1!.body));
    const queued = await world.queued(b);
    expect(queued).toHaveLength(2);
    const rows = await world.db.pool.query<{ body: Buffer }>('SELECT body FROM envelopes WHERE id = ANY($1::bigint[]) ORDER BY id', [queued]);
    expect(rows.rows[0]!.body.equals(rows.rows[1]!.body)).toBe(true);

    await start(b, rb);
    await expect.poll(() => world.queued(b), WAIT).toEqual([]);
    expect((await b.client.messages(a.username)).map((m) => m.id)).toEqual([id]);
    expect(rb.message).toHaveLength(1);
  });

  it('second message meanwhile', async () => {
    const { a, b, rb } = await pair();
    a.transport.onRequest(isPost(b.username), 'fail-before');
    await a.client.send(b.username, 'first');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await settle();
    await a.client.send(b.username, 'second');
    await settle();
    expect(await bodies(b, a.username)).toEqual([]);
    await a.clock.advance(5_000);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['first', 'second']);
    expect(rb.message.map((e) => e.message.body)).toEqual(['first', 'second']);
    // The first entry blocks the second while it waits, and the second is encrypted after it.
    const ok = posts(a, b.username).filter((p) => p.status === 204);
    expect(ok).toHaveLength(2);
    const failed = posts(a, b.username)[0]!;
    expect(JSON.stringify(ok[0]!.body)).toBe(JSON.stringify(failed.body));
    // The own-device copies go after both main deliveries of the pass.
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
  });

  it('crash between encrypt and POST', async () => {
    const { a, b, rb } = await pair();
    a.transport.onRequest(isPost(b.username), 'fail-before');
    const { id } = await a.client.send(b.username, 'survives');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await a.client.stop();
    const [entry] = await outbox(a);
    const storedEnvelopes = entry!.legs[0]!.envelopes;
    expect(storedEnvelopes).toHaveLength(1);

    const again = world.reopen(a);
    await start(again, listen(again));
    // The stored delay of the failed attempt still holds after the restart.
    await again.clock.advance(5_000);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['survives']);
    const [post] = posts(again, b.username);
    expect(post!.body.messages).toEqual(storedEnvelopes);
    expect(posts(again, b.username)).toHaveLength(1);
    expect(bundleFetches(again, b.username)).toHaveLength(0);
    expect(rb.message.map((e) => e.message.id)).toEqual([id]);
    await expect.poll(async () => (await again.client.messages(b.username))[0]!.status, WAIT).toBe('sent');
  });

  it('crash between POST and the sent batch', async () => {
    const { a, b, rb } = await pair();
    a.store.failBatch(marksSent);
    const { id } = await a.client.send(b.username, 'twice posted');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['twice posted']);
    await settle();
    expect((await a.client.messages(b.username))[0]!.status).toBe('queued');
    await a.client.stop();
    const first = posts(a, b.username);
    expect(first).toHaveLength(1);
    expect(first[0]!.status).toBe(204);

    const again = world.reopen(a);
    await start(again, listen(again));
    await expect.poll(async () => (await again.client.messages(b.username))[0]!.status, WAIT).toBe('sent');
    expect(JSON.stringify(posts(again, b.username)[0]!.body)).toBe(JSON.stringify(first[0]!.body));
    // The own-device leg (a device-list GET) may still be running once the message shows `sent`.
    await expect.poll(() => outbox(again), WAIT).toEqual([]);
    await expect.poll(() => world.queued(b), WAIT).toEqual([]);
    expect(await bodies(b, a.username)).toEqual(['twice posted']);
    expect(rb.message.map((e) => e.message.id)).toEqual([id]);
  });

  it('409 recompute', async () => {
    const { a, b, rb } = await pair();
    await a.client.send(b.username, 'one');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['one']);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);

    const b2 = await world.addDevice(b);
    const rb2 = listen(b2);
    await start(b2, rb2);
    const log = a.transport.log.length;
    await a.client.send(b.username, 'two');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['one', 'two']);
    await expect.poll(() => bodies(b2, a.username), WAIT).toEqual(['two']);
    const window = a.transport.log.slice(log);
    const toB = window.filter(isPost(b.username)) as (LogEntry & { body: SendBody })[];
    expect(toB.map((p) => p.status)).toEqual([409, 204]);
    expect(window.filter(isBundle(b.username))).toHaveLength(1);
    const [stale, ok] = toB;
    expect(stale!.body.messages.map((m) => m.deviceId)).toEqual([1]);
    expect(ok!.body.messages.map((m) => m.deviceId)).toEqual([1, await deviceId(b2)]);
    expect(ok!.body.messages[0]).toEqual(stale!.body.messages[0]);
    expect(ok!.body.deviceListVersion).toBeGreaterThan(stale!.body.deviceListVersion);
    expect((await open(b2, ok!.body.messages[1]!.envelope)).type).toBe(MessageType.PreKey);
    expect((await open(b, ok!.body.messages[0]!.envelope)).type).toBe(MessageType.PreKey);
    expect(rb.message.map((e) => e.message.body)).toEqual(['one', 'two']);
    expect(rb2.message.map((e) => e.message.body)).toEqual(['two']);
  });

  it('device removed', async () => {
    const { a, b } = await pair();
    const b2 = await world.addDevice(b);
    const rb2 = listen(b2);
    await start(b2, rb2);
    await a.client.send(b.username, 'both');
    await expect.poll(() => bodies(b2, a.username), WAIT).toEqual(['both']);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['both']);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);

    await b2.client.account.logout();
    const log = a.transport.log.length;
    await a.client.send(b.username, 'only one');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['both', 'only one']);
    const window = a.transport.log.slice(log);
    const toB = window.filter(isPost(b.username)) as (LogEntry & { body: SendBody })[];
    expect(toB.map((p) => p.status)).toEqual([409, 204]);
    expect(toB[0]!.body.messages).toHaveLength(2);
    expect(toB[1]!.body.messages.map((m) => m.deviceId)).toEqual([1]);
    expect(toB[1]!.body.messages[0]).toEqual(toB[0]!.body.messages.find((m) => m.deviceId === 1));
    expect(window.filter(isBundle(b.username))).toHaveLength(1);
  });

  it('sync copy', async () => {
    const { a, b, ra } = await pair();
    // With no other device: no sync request and no own-name bundle.
    await a.client.send(b.username, 'solo');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['solo']);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    expect(posts(a, a.username)).toEqual([]);
    expect(bundleFetches(a, a.username)).toEqual([]);

    const a2 = await world.addDevice(a);
    const ra2 = listen(a2);
    await start(a2, ra2);
    const { id } = await a.client.send(b.username, 'synced');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['solo', 'synced']);
    await expect.poll(() => bodies(a2, b.username), WAIT).toEqual(['synced']);
    expect(await a2.client.messages(b.username)).toMatchObject([{ id, direction: 'out', status: 'sent', conversation: b.username }]);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    const sync = posts(a, a.username);
    expect(sync.map((p) => p.status)).toEqual([204]);
    expect(sync[0]!.body.messages.map((m) => m.deviceId)).toEqual([await deviceId(a2)]);
    expect(bundleFetches(a, a.username)).toHaveLength(1);
    expect(ra.message).toEqual([]);
    expect(ra2.message.map((e) => e.message.id)).toEqual([id]);
    expect(ra.sent.filter((e) => e.id === id)).toEqual([{ id, conversation: b.username, status: 'sent' }]);

    // The cached own device set serves the next sync copy: no further own-name bundle.
    await a.client.send(b.username, 'synced again');
    await expect.poll(() => bodies(a2, b.username), WAIT).toEqual(['synced', 'synced again']);
    expect(bundleFetches(a, a.username)).toHaveLength(1);
  });

  it('no deliverable devices', async () => {
    const { a, b } = await pair();
    await a.client.send(b.username, 'before');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['before']);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    await b.client.account.logout();
    started.splice(started.indexOf(b), 1);

    const ra = listen(a);
    const { id } = await a.client.send(b.username, 'nobody home');
    await expect.poll(async () => (await a.client.messages(b.username)).at(-1)?.reason, WAIT).toBe('no_devices');
    expect((await a.client.messages(b.username)).at(-1)).toMatchObject({ id, status: 'queued', reason: 'no_devices' });
    expect(ra.sent).toEqual([{ id, conversation: b.username, status: 'queued', reason: 'no_devices' }]);
    expect(await outbox(a)).toHaveLength(1);
  });

  it('restart safety (Review Focus 5)', async () => {
    const { a, b, rb } = await pair();
    // Single client: two wakes produce one POST.
    await a.client.send(b.username, 'warm up');
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    const before = posts(a, b.username).length;
    a.transport.onRequest(isPost(b.username), 'fail-before');
    await a.client.send(b.username, 'once only');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(before + 1);
    await settle();
    // The retry timer fires and two more wakes join it.
    const advanced = a.clock.advance(5_000);
    a.outbox.wake();
    a.outbox.wake();
    await advanced;
    await expect.poll(async () => (await a.client.messages(b.username)).at(-1)?.status, WAIT).toBe('sent');
    await settle();
    expect(posts(a, b.username)).toHaveLength(before + 2);

    // stop() during a pending send, then a new client over the same store.
    a.transport.onRequest(isPost(b.username), 'fail-before');
    const sending = a.client.send(b.username, 'across restart');
    const stopped = a.client.stop();
    await sending;
    await stopped;
    const after = a.transport.log.length;
    const again = world.reopen(a);
    await start(again, listen(again));
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['warm up', 'once only', 'across restart']);
    await settle();
    expect(a.transport.log.length).toBe(after);
    expect(rb.message.map((e) => e.message.body)).toEqual(['warm up', 'once only', 'across restart']);
    expect(posts(again, b.username).filter((p) => p.status === 204)).toHaveLength(1);
  });

  it('stop waits for a POST in flight, and no request follows', async () => {
    const { a, b } = await pair();
    let inFlight!: () => void;
    const reached = new Promise<void>((resolve) => (inFlight = resolve));
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => (unblock = resolve));
    const inner = a.transport.request.bind(a.transport);
    a.transport.request = async (req) => {
      if (isPost(b.username)(req)) {
        inFlight();
        await blocked;
      }
      return inner(req);
    };
    await a.client.send(b.username, 'in flight');
    await reached;
    let done = false;
    const stopped = a.client.stop().then(() => (done = true));
    await settle(50);
    expect(done).toBe(false);
    unblock();
    await stopped;
    const after = a.transport.log.length;
    await settle();
    expect(a.transport.log.length).toBe(after);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['in flight']);
    expect((await a.client.messages(b.username))[0]!.status).toBe('sent');
  });

  it('logout and login re-encrypt', async () => {
    const { a, b, rb } = await pair();
    const oldDevice = await deviceId(a);
    a.transport.onRequest(isPost(b.username), 'fail-before');
    const { id } = await a.client.send(b.username, 'from the new device');
    await expect.poll(() => posts(a, b.username).length, WAIT).toBe(1);
    await expect.poll(async () => (await outbox(a))[0]?.legs[0]?.envelopes.length, WAIT).toBe(1);
    await a.client.account.logout();
    started.splice(started.indexOf(a), 1);
    expect((await outbox(a))[0]!.legs[0]!.envelopes).toEqual([]);

    await a.client.account.login({ username: a.username, password: a.password, code: world.nextTotp(a.totpSecret!) });
    const newDevice = await deviceId(a);
    expect(newDevice).not.toBe(oldDevice);
    await start(a, listen(a));
    await a.clock.advance(5_000);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['from the new device']);
    const ok = posts(a, b.username).filter((p) => p.status === 204);
    expect(ok).toHaveLength(1);
    const sealed = await open(b, ok[0]!.body.messages[0]!.envelope);
    expect(sealed.senderDeviceId).toBe(newDevice);
    expect(sealed.type).toBe(MessageType.PreKey);
    expect(rb.message.map((e) => e.message.id)).toEqual([id]);
  });

  it('bundle fetch economy', async () => {
    const { a, b } = await pair();
    const sent: string[] = [];
    for (let i = 0; i < 10; i++) {
      sent.push(`m${i}`);
      await a.client.send(b.username, `m${i}`);
    }
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(sent);
    expect((await a.client.messages(b.username)).map((m) => m.body)).toEqual(sent);
    await expect.poll(async () => (await a.client.messages(b.username)).every((m) => m.status === 'sent'), WAIT).toBe(true);
    expect(bundleFetches(a, b.username)).toHaveLength(1);
  });

  it('a changed identity holds the send: identityChanged once, nothing sent to the new key', async () => {
    const { a, b, ra } = await pair();
    await a.client.send(b.username, 'pinned');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['pinned']);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);

    // A hostile server: the next send is answered 409 and the bundle comes under another identity.
    const forger = generateIdentityKeyPair();
    const spk = generateSignedPreKey(forger, 7, 0);
    const list = signDeviceList(forger, { username: b.username, version: 1, deviceIds: [1] });
    a.transport.onRequest(isPost(b.username), { respond: { status: 409, body: { error: 'stale_device_list' } } });
    a.transport.onRequest(isBundle(b.username), {
      respond: {
        status: 200,
        body: {
          identityKey: toBase64Url(forger.signing.publicKey),
          deviceList: { username: b.username, version: 1, deviceIds: [1], signature: toBase64Url(list.signature) },
          devices: [{ deviceId: 1, signedPreKey: { id: 7, publicKey: toBase64Url(spk.keyPair.publicKey), signature: toBase64Url(spk.signature) } }],
        },
      },
    });
    const log = a.transport.log.length;
    const { id } = await a.client.send(b.username, 'held back');
    await expect.poll(() => ra.identityChanged, WAIT).toEqual([{ username: b.username }]);
    await expect.poll(async () => (await a.client.messages(b.username)).at(-1)?.reason, WAIT).toBe('identity_changed');
    expect((await a.client.messages(b.username)).at(-1)).toMatchObject({ id, status: 'queued' });
    expect((await a.client.conversations()).find((c) => c.username === b.username)?.identity).toBe('changed');

    const second = await a.client.send(b.username, 'also held');
    a.outbox.wake();
    await settle();
    const window = a.transport.log.slice(log);
    expect(window.filter(isPost(b.username))).toHaveLength(1);
    expect(window.filter(isBundle(b.username))).toHaveLength(1);
    expect(ra.identityChanged).toHaveLength(1);
    // The second entry waits behind the first (the contact is changed) without a request of its own.
    expect((await a.client.messages(b.username)).at(-1)).toMatchObject({ id: second.id, status: 'queued', reason: 'identity_changed' });
    expect(await bodies(b, a.username)).toEqual(['pinned']);
  });
});
