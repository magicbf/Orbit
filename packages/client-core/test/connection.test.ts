import { randomBytes, toBase64Url } from '@orbit/crypto';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { ensurePreKeys } from '../src/prekeys';
import { TIMING } from '../src/constants';
import { keys, listJson, loadAccount, put, type AccountRecord, type SignedPreKeyRecord } from '../src/state';
import type { ClientEvents, StoreOp } from '../src/types';
import { CrashStore } from './helpers/crash-store';
import { RawPeer } from './helpers/raw-peer';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
/** Lends its account token to every raw send (and its account to the setup tests). */
let sender: TestClient;
/** Clients started by a test; stopped after it. */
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
      linkPerAccountPerHour: unlimited,
      deliveryTokenPerAccountPerHour: unlimited,
      sealedSendsPerIpPerHour: unlimited,
      sealedBundlesPerIpPerHour: unlimited,
      sealedSendsPerRecipientPerHour: unlimited,
      bundlesPerAccountPerHour: unlimited,
      bundleTargetsPerAccountPerHour: unlimited,
      bundlesPerIpPerHour: unlimited,
    },
    // Long enough that a client whose auth frame is withheld meets its own ready timeout first.
    ws: { ...base.ws, authTimeoutMs: 60_000 },
  });
  sender = world.newClient('sender');
  await world.signUp(sender);
});

afterEach(async () => {
  for (const c of started.splice(0)) await c.client.stop();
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

async function signedUp(name = 'rcpt'): Promise<TestClient> {
  const c = world.newClient(name);
  await world.signUp(c);
  return c;
}

let peerCount = 0;
function newPeer(): RawPeer {
  peerCount += 1;
  return new RawPeer(`peer_${peerCount}_${toBase64Url(randomBytes(6)).replace(/-/g, 'x').toLowerCase()}`.slice(0, 32));
}

interface Recorded {
  states: ClientEvents['connection']['state'][];
  message: ClientEvents['message'][];
  undecryptable: ClientEvents['undecryptable'][];
  signedOut: number;
  replaced: number;
  rateLimited: ClientEvents['rateLimited'][];
  count(): number;
  state(): string | undefined;
}

function listen(c: TestClient): Recorded {
  const r: Recorded = {
    states: [],
    message: [],
    undecryptable: [],
    signedOut: 0,
    replaced: 0,
    rateLimited: [],
    count: () => r.states.length + r.message.length + r.undecryptable.length + r.signedOut + r.replaced + r.rateLimited.length,
    state: () => r.states.at(-1),
  };
  c.client.on('connection', (e) => r.states.push(e.state));
  c.client.on('message', (e) => r.message.push(e));
  c.client.on('undecryptable', (e) => r.undecryptable.push(e));
  c.client.on('signedOut', () => (r.signedOut += 1));
  c.client.on('replaced', () => (r.replaced += 1));
  c.client.on('rateLimited', (e) => r.rateLimited.push(e));
  return r;
}

async function start(c: TestClient, r: Recorded): Promise<void> {
  started.push(c);
  await c.client.start();
  await expect.poll(() => r.state(), WAIT).toBe('online');
}

/** Lets real I/O (server replies, socket events) run for `ms` of wall time. */
function settle(ms = 150): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function bodies(c: TestClient, peer: RawPeer): Promise<string[]> {
  return (await c.client.messages(peer.username, { limit: 500 })).map((m) => m.body);
}

function envelopeIds(c: TestClient, socket?: number): number[] {
  return c.transport
    .frames()
    .filter((f) => f.dir === 'in' && !f.injected && (socket === undefined || f.socket === socket))
    .map((f) => JSON.parse(f.text) as { type: string; id?: number })
    .filter((f) => f.type === 'envelope')
    .map((f) => f.id as number);
}

function ackFrames(c: TestClient, o: { swallowed?: boolean } = {}): number[][] {
  return c.transport
    .frames()
    .filter((f) => f.dir === 'out' && (f.swallowed === true) === (o.swallowed === true))
    .map((f) => JSON.parse(f.text) as { type: string; ids?: number[] })
    .filter((f) => f.type === 'ack')
    .map((f) => f.ids as number[]);
}

const writesMessage = (ops: StoreOp[]): boolean => ops.some((o) => o.type === 'put' && o.key.startsWith('message/'));

async function account(c: TestClient): Promise<AccountRecord> {
  const a = await loadAccount(c.store);
  if (a === undefined) throw new Error('no account');
  return a;
}

describe('delivery', () => {
  it('receives while online', async () => {
    const c = await signedUp();
    const r = listen(c);
    await start(c, r);
    const frames = c.transport.frames();
    expect(JSON.parse(frames.find((f) => f.dir === 'out')!.text)).toEqual({ type: 'auth', token: (await account(c)).token });

    const peer = newPeer();
    const { id } = await world.rawSend(sender, peer, c, 'hello');
    await expect.poll(() => bodies(c, peer), WAIT).toEqual(['hello']);
    expect((await c.client.messages(peer.username)).map((m) => m.id)).toEqual([id]);
    expect(r.message.map((e) => e.message.body)).toEqual(['hello']);
    await expect.poll(() => world.queued(c), WAIT).toEqual([]);
    expect(r.states).toEqual(['connecting', 'online']);
  });

  it('offline recipient receives on connect', async () => {
    const c = await signedUp();
    const r = listen(c);
    const peer = newPeer();
    for (const text of ['one', 'two', 'three']) await world.rawSend(sender, peer, c, text);
    expect(await world.queued(c)).toHaveLength(3);
    await start(c, r);
    await expect.poll(() => bodies(c, peer), WAIT).toEqual(['one', 'two', 'three']);
    await expect.poll(() => world.queued(c), WAIT).toEqual([]);
  });

  it('acks are batched and capped', async () => {
    const c = await signedUp();
    const r = listen(c);
    const peer = newPeer();
    for (let i = 0; i < 250; i++) await world.rawSend(sender, peer, c, `m${i}`, { reuseBundle: true });
    const queued = await world.queued(c);
    expect(queued).toHaveLength(250);
    await start(c, r);
    await expect.poll(async () => (await bodies(c, peer)).length, WAIT).toBe(250);
    await expect.poll(() => world.queued(c), WAIT).toEqual([]);
    expect(await bodies(c, peer)).toEqual(Array.from({ length: 250 }, (_, i) => `m${i}`));
    const acks = ackFrames(c);
    expect(acks.length).toBeGreaterThan(0);
    for (const ids of acks) {
      expect(ids.length).toBeGreaterThanOrEqual(1);
      expect(ids.length).toBeLessThanOrEqual(100);
    }
    const acked = acks.flat().sort((a, b) => a - b);
    expect(acked).toEqual(envelopeIds(c));
    expect(acked).toEqual(queued);
  });

  it('no ack before the batch: a failed store write acknowledges nothing and the reconnect redelivers', async () => {
    const c = await signedUp();
    const r = listen(c);
    const peer = newPeer();
    const { id } = await world.rawSend(sender, peer, c, 'kept');
    const queued = await world.queued(c);
    c.store.failBatch(writesMessage);
    started.push(c);
    await c.client.start();
    // online, the batch fails, the socket is closed by the client
    await expect.poll(() => r.states, WAIT).toEqual(['connecting', 'online', 'offline']);
    expect(c.transport.sockets()).toBe(1);
    expect(ackFrames(c)).toEqual([]);
    expect(await bodies(c, peer)).toEqual([]);
    expect(r.message).toEqual([]);
    await settle();
    expect(await world.queued(c)).toEqual(queued);

    await c.clock.advance(1200);
    expect(c.transport.sockets()).toBe(2);
    await expect.poll(() => world.queued(c), WAIT).toEqual([]);
    expect((await c.client.messages(peer.username)).map((m) => m.id)).toEqual([id]);
    expect(r.message).toHaveLength(1);
    expect(ackFrames(c)).toEqual([queued]);
    expect(r.undecryptable).toEqual([]);
  });

  it('crash after the batch before the ack: the redelivery is a duplicate, acknowledged, shown once', async () => {
    const c = await signedUp();
    const r = listen(c);
    const peer = newPeer();
    await world.rawSend(sender, peer, c, 'once');
    const queued = await world.queued(c);
    c.transport.swallowOutgoingFrames((t) => t.includes('"ack"'));
    await start(c, r);
    await expect.poll(() => bodies(c, peer), WAIT).toEqual(['once']);
    await expect.poll(() => ackFrames(c, { swallowed: true }), WAIT).toEqual([queued]);
    await c.client.stop();
    await settle();
    expect(await world.queued(c)).toEqual(queued);

    // The app restarts over the same store.
    const again = world.reopen(c);
    const r2 = listen(again);
    await start(again, r2);
    await expect.poll(() => world.queued(c), WAIT).toEqual([]);
    expect(ackFrames(again)).toEqual([queued]);
    expect(await bodies(again, peer)).toEqual(['once']);
    expect(r2.message).toEqual([]);
    expect(r2.undecryptable).toEqual([]);
  });
});

describe('connection', () => {
  it('reconnects with exponential backoff, capped, reset after a stable connection', async () => {
    const c = await signedUp();
    const r = listen(c);
    await start(c, r);
    // Each drop doubles the wait (1, 2, 4, 8, 16, 30, 30 s), plus at most 20 % jitter.
    for (let n = 0; n < 7; n++) {
      const base = Math.min(1000 * 2 ** n, 30_000);
      const before = c.transport.sockets();
      c.transport.dropSocket();
      expect(r.state()).toBe('offline');
      await c.clock.advance(base - 1);
      expect(c.transport.sockets()).toBe(before);
      expect(r.state()).toBe('offline');
      await c.clock.advance(base * 0.2 + 1);
      expect(c.transport.sockets()).toBe(before + 1);
      expect(r.state()).toBe('connecting');
    }
    expect(c.clock.pendingTimers()).toBe(1); // the ready timeout of the socket being opened
    await expect.poll(() => r.state(), WAIT).toBe('online');

    // A connection that stayed up 10 s resets the backoff.
    await c.clock.advance(10_000);
    const before = c.transport.sockets();
    c.transport.dropSocket();
    await c.clock.advance(999);
    expect(c.transport.sockets()).toBe(before);
    await c.clock.advance(201);
    expect(c.transport.sockets()).toBe(before + 1);
    await expect.poll(() => r.state(), WAIT).toBe('online');
    // Only transitions are reported.
    for (let i = 1; i < r.states.length; i++) expect(r.states[i]).not.toBe(r.states[i - 1]);
  });

  it('closes and reconnects when ready does not come within 10 s', async () => {
    const c = await signedUp();
    const r = listen(c);
    await start(c, r);
    let withhold = true;
    c.transport.swallowOutgoingFrames((t) => withhold && t.includes('"auth"'));
    c.transport.dropSocket();
    await c.clock.advance(999);
    while (c.transport.sockets() < 2) await c.clock.advance(10);
    // The socket was opened within the last 10 ms of clock time; the server never answers it.
    await settle();
    expect(r.state()).toBe('connecting');
    await c.clock.advance(9_985);
    expect(r.state()).toBe('connecting');
    await c.clock.advance(15);
    expect(r.state()).toBe('offline');
    await expect.poll(() => c.transport.openSockets(), WAIT).toBe(0);
    withhold = false;
    await c.clock.advance(2400);
    expect(c.transport.sockets()).toBe(3);
    await expect.poll(() => r.state(), WAIT).toBe('online');
  });

  it('4001 signs out and does not reconnect', async () => {
    const c = await signedUp();
    const r = listen(c);
    await start(c, r);
    const token = (await account(c)).token!;
    const res = await world.makeTransport().request({ method: 'DELETE', path: '/v1/devices/1', token });
    expect(res.status).toBe(204);
    await expect.poll(() => r.signedOut, WAIT).toBe(1);
    expect(await c.client.account.status()).toEqual({ state: 'signed_out', username: c.username });
    expect(r.state()).toBe('offline');
    const sockets = c.transport.sockets();
    await c.clock.advance(120_000);
    await settle();
    expect(c.transport.sockets()).toBe(sockets);
    expect(c.clock.pendingTimers()).toBe(0);
    expect(r.signedOut).toBe(1);
    await rejectsWith(c.client.start(), 'not_signed_in');
    expect((await c.store.list('prekey/')).length).toBe(0);
  });

  it('a 401 on a request signs out once; an intentional logout never reports signedOut', async () => {
    const c = await signedUp();
    const r = listen(c);
    const token = (await account(c)).token!;
    expect((await world.makeTransport().request({ method: 'DELETE', path: '/v1/devices/1', token })).status).toBe(204);
    await rejectsWith(c.core.queue.run(() => ensurePreKeys(c.core)), 'invalid_credentials');
    await rejectsWith(c.core.api.keyCount(), 'invalid_credentials');
    await expect.poll(() => r.signedOut, WAIT).toBe(1);
    await c.core.queue.idle();
    await settle(50);
    expect(r.signedOut).toBe(1);
    expect((await c.client.account.status()).state).toBe('signed_out');

    const d = await signedUp();
    const rd = listen(d);
    const dToken = (await account(d)).token!;
    expect((await world.makeTransport().request({ method: 'DELETE', path: '/v1/devices/1', token: dToken })).status).toBe(204);
    await d.client.account.logout();
    await d.core.queue.idle();
    await settle(50);
    expect(rd.signedOut).toBe(0);
    expect((await d.client.account.status()).state).toBe('signed_out');
  });

  it('a 4001 while a login call is unsettled ends the run: a later start() tries again', async () => {
    const c = await signedUp();
    const r = listen(c);
    await start(c, r);
    // Hold the queue so that the login call is still unsettled when the close arrives.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const blocker = c.core.queue.run(() => gate);
    const login = c.client.account.login({ username: c.username, password: c.password, code: '123456' });
    const token = (await account(c)).token!;
    expect((await world.makeTransport().request({ method: 'DELETE', path: '/v1/devices/1', token })).status).toBe(204);
    await expect.poll(() => r.state(), WAIT).toBe('offline');
    release();
    await blocker;
    // Signed in already: the login call itself is refused, and it owned the close (no `signedOut` from it).
    await rejectsWith(login, 'invalid_state');
    expect(r.signedOut).toBe(0);
    expect(c.clock.pendingTimers()).toBe(0);

    // The run did not survive the close: start() runs again, meets the revoked token and signs out.
    await rejectsWith(c.client.start(), 'invalid_credentials');
    await expect.poll(() => r.signedOut, WAIT).toBe(1);
    expect((await c.client.account.status()).state).toBe('signed_out');
    await rejectsWith(c.client.start(), 'not_signed_in');
    expect(c.clock.pendingTimers()).toBe(0);
  });

  it('4000 replaced: the older instance reports it and does not reconnect', async () => {
    const c = await signedUp();
    const r = listen(c);
    await start(c, r);
    const copy = new CrashStore();
    await copy.batch(Object.entries(await c.store.snapshot()).map(([key, value]) => ({ type: 'put', key, value })));
    const twin = world.reopen(c, copy);
    const rt = listen(twin);
    await start(twin, rt);
    await expect.poll(() => r.replaced, WAIT).toBe(1);
    expect(r.state()).toBe('offline');
    const sockets = c.transport.sockets();
    await c.clock.advance(120_000);
    await settle();
    expect(c.transport.sockets()).toBe(sockets);
    expect(c.clock.pendingTimers()).toBe(0);
    expect((await c.client.account.status()).state).toBe('signed_in');

    // The first instance can take over again.
    await start(c, r);
    await expect.poll(() => rt.replaced, WAIT).toBe(1);
    expect(r.signedOut + rt.signedOut).toBe(0);
  });

  it('ignores hostile frames and stays online', async () => {
    const c = await signedUp();
    const r = listen(c);
    await start(c, r);
    await expect.poll(() => c.transport.frames().some((f) => f.text.includes('queue_empty')), WAIT).toBe(true);
    await c.core.queue.idle();
    const batches = c.store.batches.length;
    const sockets = c.transport.sockets();
    const events = r.count();
    const hostile = [
      '\u0000\u0001\u0002�￿',
      '{',
      '[]',
      'null',
      '42',
      '"ready"',
      '{"type":"envelope"}',
      '{"type":"envelope","id":"x","envelope":5}',
      '{"type":"envelope","id":0,"envelope":"AAAA"}',
      '{"type":"envelope","id":-3,"envelope":"AAAA"}',
      '{"type":"envelope","id":1.5,"envelope":"AAAA"}',
      '{"type":"envelope","id":9007199254740993,"envelope":"AAAA"}',
      '{"type":"envelope","id":5,"envelope":"AAAA","extra":1}',
      '{"type":"ready","extra":1}',
      '{"type":"queue_empty","extra":1}',
      '{"type":"ack","ids":[1]}',
      '{"type":"Ready"}',
      '{"__proto__":{"type":"ready"}}',
      'x'.repeat(2 * 1024 * 1024),
      JSON.stringify({ type: 'envelope', id: 77, envelope: 'A'.repeat(2 * 1024 * 1024) }),
    ];
    for (const f of hostile) expect(() => c.transport.injectFrame(f)).not.toThrow();
    await c.core.queue.idle();
    await settle();
    expect(c.store.batches.length).toBe(batches);
    expect(r.count()).toBe(events);
    expect(r.state()).toBe('online');
    expect(c.transport.sockets()).toBe(sockets);
    expect(ackFrames(c)).toEqual([]);

    // An envelope that is not base64url can never become readable: acknowledged and dropped, reported once.
    c.transport.injectFrame('{"type":"envelope","id":987654321,"envelope":"not base64!"}');
    c.transport.injectFrame('{"type":"envelope","id":987654321,"envelope":"not base64!"}');
    await expect.poll(() => ackFrames(c), WAIT).toEqual([[987654321]]);
    expect(r.undecryptable).toEqual([{ reason: 'unreadable' }]);
    expect(c.store.batches.length).toBe(batches);

    // Still working.
    const peer = newPeer();
    await world.rawSend(sender, peer, c, 'still here');
    await expect.poll(() => bodies(c, peer), WAIT).toEqual(['still here']);
    expect(r.state()).toBe('online');
    expect(c.transport.sockets()).toBe(sockets);
  });

  it('start, stop, start: no leftover timers or sockets, one socket for two starts', async () => {
    const c = await signedUp();
    const r = listen(c);
    await Promise.all([c.client.start(), c.client.start()]);
    started.push(c);
    await expect.poll(() => r.state(), WAIT).toBe('online');
    expect(c.transport.sockets()).toBe(1);
    await c.client.start();
    expect(c.transport.sockets()).toBe(1);

    await Promise.all([c.client.stop(), c.client.stop()]);
    expect(c.clock.pendingTimers()).toBe(0);
    expect(r.states).toEqual(['connecting', 'online', 'offline']);
    await expect.poll(() => c.transport.openSockets(), WAIT).toBe(0);
    const events = r.count();
    const requests = c.transport.log.length;
    const peer = newPeer();
    await world.rawSend(sender, peer, c, 'while stopped');
    await c.clock.advance(120_000);
    await settle();
    expect(await world.queued(c)).toHaveLength(1);
    expect(r.count()).toBe(events);
    expect(c.transport.log.length).toBe(requests);
    expect(c.transport.sockets()).toBe(1);
    await c.client.stop();
    expect(r.count()).toBe(events);

    // Stop during the setup step of start(): nothing connects.
    const p = c.client.start();
    await c.client.stop();
    await p;
    expect(c.clock.pendingTimers()).toBe(0);
    expect(c.transport.sockets()).toBe(1);

    // Stop while the socket is still opening: its late events are ignored.
    const n = r.states.length;
    await c.client.start();
    expect(r.state()).toBe('connecting');
    await c.client.stop();
    expect(r.states.slice(n)).toEqual(['connecting', 'offline']);
    expect(c.clock.pendingTimers()).toBe(0);
    await expect.poll(() => c.transport.openSockets(), WAIT).toBe(0);
    await settle();
    expect(r.states.slice(n)).toEqual(['connecting', 'offline']);
    expect(await world.queued(c)).toHaveLength(1);

    await start(c, r);
    await expect.poll(() => bodies(c, peer), WAIT).toEqual(['while stopped']);
    await expect.poll(() => world.queued(c), WAIT).toEqual([]);
    await c.client.stop();
    expect(c.clock.pendingTimers()).toBe(0);
    await expect.poll(() => c.transport.openSockets(), WAIT).toBe(0);

    // Stop during the backoff wait.
    await start(c, r);
    c.transport.dropSocket();
    expect(c.clock.pendingTimers()).toBe(1);
    await c.client.stop();
    expect(c.clock.pendingTimers()).toBe(0);
  });

  it('prekey upkeep runs again every 6 hours while online; the timer goes with the socket and with stop()', async () => {
    const c = await signedUp();
    const r = listen(c);
    const counts = (): number => c.transport.log.filter((e) => e.path === '/v1/keys/count' && e.status === 200).length;
    await start(c, r);
    // At start() and once after the backlog.
    await expect.poll(counts, WAIT).toBe(2);
    await c.core.queue.idle();
    // The profile key that start() generated made the backup pending: let its debounce run out.
    await c.clock.advance(TIMING.backupDebounceMs);
    await c.core.queue.idle();
    // Online: the upkeep timer is the only timer.
    expect(c.clock.pendingTimers()).toBe(1);

    // The one-time prekeys run low while the connection stays up.
    await world.db.pool.query(
      `DELETE FROM one_time_prekeys WHERE account_id = (SELECT id FROM accounts WHERE username = $1) AND id > 5`,
      [c.username],
    );
    await c.clock.advance(TIMING.upkeepIntervalMs - TIMING.backupDebounceMs - 1);
    await settle();
    expect(counts()).toBe(2);
    await c.clock.advance(1);
    await expect.poll(counts, WAIT).toBe(3);
    await expect.poll(() => c.core.api.keyCount(), WAIT).toBe(85);
    expect(c.clock.pendingTimers()).toBe(1);

    // Past 7 days on the same connection the signed prekey is rotated.
    const sockets = c.transport.sockets();
    await c.clock.advance(TIMING.signedPreKeyRotateMs);
    await expect.poll(async () => (await listJson<SignedPreKeyRecord>(c.store, keys.signedPreKeyPrefix)).length, WAIT).toBe(2);
    await expect.poll(async () => (await account(c)).signedPreKeyUploaded, WAIT).toBe(2);
    expect(c.transport.sockets()).toBe(sockets);

    // A dropped socket takes its upkeep timer along: only the reconnect timer is left.
    await c.core.queue.idle();
    c.transport.dropSocket();
    expect(c.clock.pendingTimers()).toBe(1);
    const before = counts();
    // The connection was stable, so the first reconnect comes after 1 s plus at most 20 % jitter.
    await c.clock.advance(1200);
    await expect.poll(() => r.state(), WAIT).toBe('online');
    await expect.poll(counts, WAIT).toBe(before + 1);
    await c.core.queue.idle();
    expect(c.clock.pendingTimers()).toBe(1);

    await c.client.stop();
    expect(c.clock.pendingTimers()).toBe(0);
    const after = counts();
    await c.clock.advance(TIMING.upkeepIntervalMs * 2);
    await settle();
    expect(counts()).toBe(after);
  });

  it('a rate-limited prekey check is reported and does not stop start()', async () => {
    const c = await signedUp();
    const r = listen(c);
    c.transport.onRequest((q) => q.path === '/v1/keys/count', { respond: { status: 429, body: { error: 'rate_limited' }, retryAfterSeconds: 7 } });
    await start(c, r);
    expect(r.rateLimited[0]).toEqual({ retryAfterSeconds: 7 });
    // The check is repeated once the backlog is delivered.
    await expect.poll(() => c.transport.log.filter((e) => e.path === '/v1/keys/count' && e.status === 200).length, WAIT).toBe(1);
  });

  it('start rejects when signed out', async () => {
    const c = world.newClient();
    await rejectsWith(c.client.start(), 'not_signed_in');
    expect(c.transport.sockets()).toBe(0);
    await c.client.stop();
  });

  it('start completes a login that stopped at the list step; a hard refusal rejects start', async () => {
    const stuck = async (): Promise<TestClient> => {
      const c = world.newClient();
      c.username = sender.username;
      await c.store.batch([put(keys.account, { ...(await account(sender)), token: null, deviceId: null })]);
      c.transport.onRequest((q) => q.method === 'PUT' && q.path === '/v1/device-list', 'fail-before');
      await rejectsWith(
        c.client.account.login({ username: sender.username, password: sender.password, code: world.nextTotp(sender.totpSecret!) }),
        'network',
      );
      expect((await account(c)).setup).toBe('list');
      return c;
    };
    const listed = async (c: TestClient): Promise<number[]> => (await c.core.api.devices()).deviceList?.deviceIds ?? [];

    const a = await stuck();
    const ra = listen(a);
    await start(a, ra);
    expect((await account(a)).setup).toBe('complete');
    expect(await listed(a)).toContain((await account(a)).deviceId);
    await a.client.stop();

    // A refusal that waiting will not fix rejects start() and opens no socket.
    const b = await stuck();
    const rb = listen(b);
    b.transport.onRequest((q) => q.method === 'PUT' && q.path === '/v1/device-list', {
      respond: { status: 422, body: { error: 'bad_signature' } },
    });
    await rejectsWith(b.client.start(), 'bad_signature');
    expect(b.transport.sockets()).toBe(0);
    // A network failure does not: start connects and the setup completes once online.
    b.transport.onRequest((q) => q.method === 'PUT' && q.path === '/v1/device-list', 'fail-before');
    await start(b, rb);
    await expect.poll(async () => (await account(b)).setup, WAIT).toBe('complete');
    // The PUT failed during start() and succeeded after the connection came up.
    const puts = b.transport.log.filter((e) => e.method === 'PUT' && e.path === '/v1/device-list').map((e) => e.status);
    expect(puts.slice(-3)).toEqual([422, undefined, 200]);
    expect(await listed(b)).toContain((await account(b)).deviceId);
  });
});
