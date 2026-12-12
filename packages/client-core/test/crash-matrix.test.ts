import { testConfig } from '@orbit/server/testing/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/state';
import type { ClientEvents, StoreOp } from '../src/types';
import type { ControlledTransport, LogEntry } from './helpers/controlled-transport';
import { createWorld, type TestClient, type World } from './helpers/world';

/**
 * The crash matrix (plan 04, task 15): A and B exchange 20 messages each way, one at a time; every third message has
 * one of the five crash points injected. The points come from a seeded shuffle that holds each point at least twice,
 * so a failure is reproducible with `ORBIT_CRASH_SEED=<seed>`.
 */

const WAIT = { timeout: 15_000, interval: 20 };
const SEED = Number(process.env['ORBIT_CRASH_SEED'] ?? 0x5eed04);
const PER_DIRECTION = 20;

type Point = 1 | 2 | 3 | 4 | 5;
const POINT_NAMES: Record<Point, string> = {
  1: 'store failure before the receive batch',
  2: 'crash after the receive batch before the ack',
  3: 'crash between the encrypt batch and the POST',
  4: 'lost POST reply',
  5: 'crash between the POST and the sent batch',
};

/** mulberry32: a small deterministic PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` points: each of the five twice, the rest picked at random, all shuffled. */
function schedule(seed: number, count: number): Point[] {
  const rand = prng(seed);
  const all: Point[] = [1, 2, 3, 4, 5, 1, 2, 3, 4, 5];
  while (all.length < count) all.push((1 + Math.floor(rand() * 5)) as Point);
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [all[i], all[j]] = [all[j]!, all[i]!];
  }
  return all;
}

let world: World;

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

afterAll(async () => {
  await world.close();
});

/** One account across restarts: the current client and everything every instance of it saw. */
interface Party {
  c: TestClient;
  transports: ControlledTransport[];
  states: ClientEvents['connection']['state'][];
  /** Ids of every `message` event, over all instances. */
  shown: string[];
  undecryptable: ClientEvents['undecryptable'][];
}

function attach(p: Party, c: TestClient): void {
  p.c = c;
  p.transports.push(c.transport);
  p.states = [];
  const states = p.states;
  c.client.on('connection', (e) => states.push(e.state));
  c.client.on('message', (e) => p.shown.push(e.message.id));
  c.client.on('undecryptable', (e) => p.undecryptable.push(e));
}

async function party(name: string): Promise<Party> {
  const c = world.newClient(name);
  await world.signUp(c);
  const p: Party = { c, transports: [], states: [], shown: [], undecryptable: [] };
  attach(p, c);
  await c.client.start();
  await expect.poll(() => p.states.at(-1), WAIT).toBe('online');
  return p;
}

/** Stops the current instance (a crash: nothing more runs) and starts a new one over the same store. */
async function restart(p: Party): Promise<void> {
  const old = p.c;
  await old.client.stop();
  expect(old.clock.pendingTimers()).toBe(0);
  const again = world.reopen(old);
  // Wall time goes on across the restart: stored retry times stay meaningful.
  await again.clock.advance(old.clock.now() - again.clock.now());
  attach(p, again);
  await again.client.start();
  await expect.poll(() => p.states.at(-1), WAIT).toBe('online');
}

const isPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/messages/${to}`;
const writesFrom = (from: string) => (ops: StoreOp[]) => ops.some((o) => o.type === 'put' && o.key.startsWith(keys.messagePrefix(from)));
const marksSent = (ops: StoreOp[]): boolean =>
  ops.some((o) => o.type === 'put' && o.key.startsWith('message/') && (JSON.parse(o.value) as { status: string }).status === 'sent');

/** Every request `p` made so far, over all instances, with the position to slice from later. */
function mark(p: Party): number[] {
  return p.transports.map((t) => t.log.length);
}

function since(p: Party, at: number[]): LogEntry[] {
  return p.transports.flatMap((t, i) => t.log.slice(at[i] ?? 0));
}

async function bodies(c: TestClient, conversation: string): Promise<string[]> {
  return (await c.client.messages(conversation, { limit: 500 })).map((m) => m.body);
}

async function lastStatus(c: TestClient, conversation: string): Promise<string | undefined> {
  return (await c.client.messages(conversation, { limit: 500 })).at(-1)?.status;
}

describe('crash matrix', () => {
  const points = schedule(SEED, Math.floor((2 * PER_DIRECTION) / 3));

  it(`20 messages each way, a crash point on every third (seed ${SEED}: ${points.join(',')})`, { timeout: 120_000 }, async () => {
    const a = await party('a');
    const b = await party('b');
    /** Both directions in one list: the conversation as each side should show it. */
    const conversation: string[] = [];
    const ids: string[] = [];
    let injected = 0;

    for (let n = 0; n < 2 * PER_DIRECTION; n++) {
      const [s, r] = n % 2 === 0 ? [a, b] : [b, a];
      const from = s.c.username;
      const to = r.c.username;
      const point: Point | null = n % 3 === 2 ? points[injected++]! : null;
      const text = `m${n} ${from}>${to}${point === null ? '' : ` p${point}`}`;
      const step = `message ${n} (${point === null ? 'no crash' : POINT_NAMES[point]}, seed ${SEED})`;
      const sentBefore = mark(s);
      const batchesBefore = { s: s.c.store.batches.length, r: r.c.store.batches.length };

      if (point === 1) r.c.store.failBatch(writesFrom(from));
      if (point === 2) r.c.transport.swallowOutgoingFrames((t) => t.includes('"ack"'));
      if (point === 3) s.c.transport.onRequest(isPost(to), 'fail-before');
      if (point === 4) s.c.transport.onRequest(isPost(to), 'fail-after');
      if (point === 5) s.c.store.failBatch(marksSent);

      const { id } = await s.c.client.send(to, text);
      ids.push(id);
      conversation.push(text);

      switch (point) {
        case 1: {
          // The batch fails, nothing is acknowledged, the client drops the socket; the reconnect redelivers.
          await expect.poll(() => r.c.store.batches.slice(batchesBefore.r).some(writesFrom(from)), WAIT).toBe(true);
          await expect.poll(() => r.states.at(-1), WAIT).toBe('offline');
          expect(await bodies(r.c, from)).toEqual(conversation.slice(0, -1));
          // The reconnect delay grows with each drop that follows a short connection: step until it fires.
          const sockets = r.c.transport.sockets();
          for (let i = 0; i < 80 && r.c.transport.sockets() === sockets; i++) await r.c.clock.advance(500);
          expect(r.c.transport.sockets(), step).toBe(sockets + 1);
          break;
        }
        case 2: {
          // Stored, the ack never leaves; the app dies and restarts over the same store.
          await expect.poll(() => bodies(r.c, from), WAIT).toEqual(conversation);
          await expect
            .poll(() => r.c.transport.frames().some((f) => f.dir === 'out' && f.swallowed === true && f.text.includes('"ack"')), WAIT)
            .toBe(true);
          await restart(r);
          break;
        }
        case 3: {
          // The envelope is stored; the POST never leaves; the app dies and restarts.
          await expect.poll(() => since(s, sentBefore).filter(isPost(to)).length, WAIT).toBe(1);
          await restart(s);
          await s.c.clock.advance(5_000);
          break;
        }
        case 4: {
          // The server stored it, the reply is lost: the retry timer sends the same bytes again.
          await expect.poll(async () => (await s.c.client.messages(to, { limit: 500 })).at(-1)?.reason, WAIT).toBe('network');
          await s.c.clock.advance(5_000);
          break;
        }
        case 5: {
          // Delivered, but the `sent` batch fails; the app dies and restarts, which sends the stored bytes again.
          await expect.poll(() => s.c.store.batches.slice(batchesBefore.s).some(marksSent), WAIT).toBe(true);
          await restart(s);
          break;
        }
        default:
          break;
      }

      await expect.poll(() => bodies(r.c, from), { ...WAIT, message: step }).toEqual(conversation);
      await expect.poll(() => lastStatus(s.c, to), { ...WAIT, message: step }).toBe('sent');
      await expect.poll(() => world.queued(r.c), { ...WAIT, message: step }).toEqual([]);
      await expect.poll(async () => (await s.c.store.list(keys.outboxPrefix)).length, { ...WAIT, message: step }).toBe(0);

      // Every POST of this message's leg carried the same bytes, and one was accepted.
      const posted = since(s, sentBefore).filter(isPost(to));
      expect(posted.length, step).toBeGreaterThanOrEqual(1);
      expect(posted.some((p) => p.status === 204), step).toBe(true);
      const first = JSON.stringify(posted[0]!.body);
      for (const p of posted) expect(JSON.stringify(p.body), step).toBe(first);
      if (point === 3 || point === 4 || point === 5) expect(posted.length, step).toBe(2);
    }

    expect(injected).toBe(points.length);
    // Both sides show the same conversation, in send order, each message once.
    expect(await bodies(a.c, b.c.username)).toEqual(conversation);
    expect(await bodies(b.c, a.c.username)).toEqual(conversation);
    const inA = await a.c.client.messages(b.c.username, { limit: 500 });
    const inB = await b.c.client.messages(a.c.username, { limit: 500 });
    expect(inA.map((m) => m.id)).toEqual(ids);
    expect(inB.map((m) => m.id)).toEqual(ids);
    expect(inA.filter((m) => m.direction === 'out').every((m) => m.status === 'sent')).toBe(true);
    expect(inB.filter((m) => m.direction === 'out').every((m) => m.status === 'sent')).toBe(true);
    // `message` events: each incoming message exactly once over every instance of the receiver.
    expect([...a.shown].sort()).toEqual(ids.filter((_, n) => n % 2 === 1).sort());
    expect([...b.shown].sort()).toEqual(ids.filter((_, n) => n % 2 === 0).sort());
    expect(a.undecryptable).toEqual([]);
    expect(b.undecryptable).toEqual([]);

    for (const p of [a, b]) {
      await p.c.client.stop();
      expect(p.c.clock.pendingTimers()).toBe(0);
    }
  });
});
