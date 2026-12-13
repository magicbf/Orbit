import { randomBytes } from 'node:crypto';
import { testConfig } from '@orbit/server/testing/config';
import { expect } from 'vitest';
import { keys } from '../../src/state';
import type { ClientEvents } from '../../src/types';
import { createWorld, type TestClient, type World } from './world';

/**
 * The three-client scenario of plan 04, task 15, shared by `scenario.test.ts` (which checks its end state) and
 * `log-scan.test.ts` (which scans everything it logged).
 *
 * A, B and C exchange 10 messages each way per pair (60 messages), one at a time, each waited for on every device
 * that is online. C is offline for the first half and receives its backlog when it starts; B restarts after its
 * third round (a new client over the same store) while a message to it waits on the server; A's second device logs
 * in when the second half begins and receives sync copies of A's messages and its own copies of A's incoming ones;
 * every third message is sent with its outbound POST failing once (the retry timer sends it again).
 */

const WAIT = { timeout: 15_000, interval: 20 };

export function scenarioWorld(): Promise<World> {
  const base = testConfig();
  const unlimited = 1_000_000;
  return createWorld({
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
    // The test server's 300 ms auth timeout and 200 ms ping interval run in real time, while the clients' reconnect timers run
    // on fake clocks nobody advances here: on a loaded machine a late auth frame or pong makes the server drop a socket, and
    // that client then stays offline. Long enough that only a real stall trips them.
    ws: { ...base.ws, authTimeoutMs: 60_000, pingIntervalMs: 30_000 },
  });
}

type Name = 'A' | 'B' | 'C';

/** One device across restarts. */
interface Device {
  c: TestClient;
  online: boolean;
  states: ClientEvents['connection']['state'][];
}

export interface ScenarioResult {
  /** The clients at the end (stopped): A, A's second device, B (after its restart), C. */
  a: TestClient;
  a2: TestClient;
  b: TestClient;
  c: TestClient;
  /** Every client instance of the run, B's first one included. */
  instances: TestClient[];
  /** The conversation of each pair, as both sides should show it. */
  expected: { pair: [TestClient, TestClient]; bodies: string[] }[];
  /** A's conversations from the moment A2 logged in, by peer username. */
  sinceA2: Map<string, string[]>;
  recoveryCodes: string[];
  texts: string[];
  undecryptable: ClientEvents['undecryptable'][];
  /** `pendingTimers()` read right after every `stop()` of the run. */
  timersAfterStop: number[];
}

const isPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/messages/${to}`;

export async function runScenario(world: World): Promise<ScenarioResult> {
  const tag = randomBytes(4).toString('hex');
  const instances: TestClient[] = [];
  const undecryptable: ClientEvents['undecryptable'][] = [];
  const timersAfterStop: number[] = [];
  const recoveryCodes: string[] = [];
  const texts: string[] = [];

  const watch = (c: TestClient): Device => {
    instances.push(c);
    const d: Device = { c, online: false, states: [] };
    c.client.on('connection', (e) => d.states.push(e.state));
    c.client.on('undecryptable', (e) => undecryptable.push(e));
    return d;
  };
  const start = async (d: Device): Promise<void> => {
    await d.c.client.start();
    await expect.poll(() => d.states.at(-1), WAIT).toBe('online');
    d.online = true;
  };
  const stop = async (d: Device): Promise<void> => {
    await d.c.client.stop();
    d.online = false;
    timersAfterStop.push(d.c.clock.pendingTimers());
  };
  const signedUp = async (name: string): Promise<Device> => {
    const c = world.newClient(name);
    recoveryCodes.push((await world.signUp(c)).recoveryCode);
    return watch(c);
  };

  const A = await signedUp('a');
  const B = await signedUp('b');
  const C = await signedUp('c');
  let A2: Device | null = null;
  const devices = (n: Name): Device[] => (n === 'A' ? [A, ...(A2 === null ? [] : [A2])] : n === 'B' ? [B] : [C]);
  const main = (n: Name): Device => devices(n)[0]!;
  const user = (n: Name): string => main(n).c.username;

  const conv = new Map<string, string[]>();
  const pairKey = (x: Name, y: Name): string => [x, y].sort().join('');
  for (const k of ['AB', 'BC', 'AC']) conv.set(k, []);
  let sinceA2: Map<string, string[]> | null = null;

  const bodies = async (c: TestClient, peer: string): Promise<string[]> =>
    (await c.client.messages(peer, { limit: 500 })).map((m) => m.body);

  let count = 0;
  const send = async (from: Name, to: Name, o: { receiverDown?: boolean } = {}): Promise<void> => {
    const n = count++;
    const text = `${from}>${to} ${n} ${tag}`;
    texts.push(text);
    const sender = main(from);
    const failOnce = n % 3 === 2;
    const attempts = sender.c.transport.log.filter(isPost(user(to))).length;
    if (failOnce) sender.c.transport.onRequest(isPost(user(to)), 'fail-before');
    await sender.c.client.send(user(to), text);
    conv.get(pairKey(from, to))!.push(text);
    if (from === 'A' || to === 'A') sinceA2?.get(user(from === 'A' ? to : from))!.push(text);
    if (failOnce) {
      await expect.poll(() => sender.c.transport.log.filter(isPost(user(to))).length, WAIT).toBeGreaterThan(attempts);
      await expect.poll(async () => (await sender.c.client.messages(user(to))).at(-1)?.reason, WAIT).toBe('network');
      await sender.c.clock.advance(5_000);
    }
    const label = `message ${n} ${from}>${to}`;
    await expect.poll(async () => (await sender.c.client.messages(user(to))).at(-1)?.status, { ...WAIT, message: label }).toBe('sent');
    await expect.poll(async () => (await sender.c.store.list(keys.outboxPrefix)).length, { ...WAIT, message: label }).toBe(0);
    if (o.receiverDown === true) return;
    for (const d of devices(to).filter((x) => x.online)) {
      const want = d === A2 ? sinceA2!.get(user(from))! : conv.get(pairKey(from, to))!;
      await expect.poll(() => bodies(d.c, user(from)), { ...WAIT, message: label }).toEqual(want);
    }
    // A's second device gets a sync copy of what A sends.
    if (from === 'A' && A2 !== null) {
      await expect.poll(() => bodies(A2!.c, user(to)), { ...WAIT, message: label }).toEqual(sinceA2!.get(user(to)));
    }
  };

  // ---- first half: C offline ------------------------------------------------------------------
  await start(A);
  await start(B);
  for (let i = 0; i < 5; i++) {
    if (i === 3) {
      // B restarts; a message to it waits on the server meanwhile.
      await stop(B);
      await send('A', 'B', { receiverDown: true });
      const again = watch(world.reopen(B.c));
      await again.c.clock.advance(B.c.clock.now() - again.c.clock.now());
      B.c = again.c;
      B.states = again.states;
      await start(B);
      await expect.poll(() => bodies(B.c, user('A')), WAIT).toEqual(conv.get('AB'));
    } else {
      await send('A', 'B');
    }
    await send('B', 'A');
    await send('A', 'C', { receiverDown: true });
    await send('B', 'C', { receiverDown: true });
  }

  // ---- second half: C receives its backlog, A's second device joins ----------------------------
  await start(C);
  await expect.poll(() => bodies(C.c, user('A')), WAIT).toEqual(conv.get('AC'));
  await expect.poll(() => bodies(C.c, user('B')), WAIT).toEqual(conv.get('BC'));
  await expect.poll(() => world.queued(C.c), WAIT).toEqual([]);

  A2 = watch(await world.addDevice(A.c));
  sinceA2 = new Map([
    [user('B'), []],
    [user('C'), []],
  ]);
  await start(A2);

  for (let i = 0; i < 5; i++) {
    await send('A', 'B');
    await send('B', 'A');
    await send('A', 'C');
    await send('C', 'A');
    await send('B', 'C');
    await send('C', 'B');
  }
  for (let i = 0; i < 5; i++) {
    await send('C', 'A');
    await send('C', 'B');
  }

  for (const n of ['A', 'B', 'C'] as const) await expect.poll(() => world.queued(main(n).c), WAIT).toEqual([]);
  for (const d of [A, A2, B, C]) await stop(d);

  return {
    a: A.c,
    a2: A2.c,
    b: B.c,
    c: C.c,
    instances,
    expected: [
      { pair: [A.c, B.c], bodies: conv.get('AB')! },
      { pair: [B.c, C.c], bodies: conv.get('BC')! },
      { pair: [A.c, C.c], bodies: conv.get('AC')! },
    ],
    sinceA2,
    recoveryCodes,
    texts,
    undecryptable,
    timersAfterStop,
  };
}
