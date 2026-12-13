import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { encodeContent } from '@orbit/protocol';
import { keys, listJson, loadSessions, type MessageRecord, type OutboxRecord } from '../src/state';
import type { Message } from '../src/types';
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
const postsTo = (c: TestClient, u: string, from = 0): number =>
  c.transport.log.slice(from).filter((r) => r.method === 'POST' && (r.path === `/v1/messages/${u}` || r.path === `/v1/sealed/messages/${u}`)).length;



const bundleGets = (c: TestClient): number => c.transport.log.filter((r) => r.method === 'GET' && r.path.includes('/bundles/')).length;
const sendsTo = (c: TestClient, u: string): number => postsTo(c, u);
const settle = () => new Promise((r) => setTimeout(r, 250));

function collect(c: TestClient): string[] {
  const got: string[] = [];
  c.client.on('typing', (e) => got.push(e.username));
  return got;
}

async function chat(name: string): Promise<{ a: TestClient; b: TestClient }> {
  const a = world.newClient(`${name}a`, { shareProfileKey: true });
  const b = world.newClient(`${name}b`, { shareProfileKey: true });
  await world.signUp(a);
  await world.signUp(b);
  await start(a);
  await start(b);
  await a.client.send(b.username, 'one');
  await expect.poll(async () => (await b.client.requests.list()).length, WAIT).toBe(1);
  await b.client.requests.accept(a.username);
  await b.client.send(a.username, 'hi');
  await expect.poll(async () => (await msgs(a, b.username)).length, WAIT).toBe(2);
  await idle(a);
  await idle(b);
  return { a, b };
}

describe('typing', () => {
  it('delivers one typing event, throttled to one per 5 000 ms, and stores nothing', async () => {
    const { a, b } = await chat('ty');
    const got = collect(b);
    await a.client.typing(b.username);
    await expect.poll(() => got, WAIT).toEqual([a.username]);
    const posts = sendsTo(a, b.username);
    await a.client.typing(b.username);
    await a.clock.advance(4_999);
    await a.client.typing(b.username);
    expect(sendsTo(a, b.username)).toBe(posts);
    await a.clock.advance(1);
    await a.client.typing(b.username);
    await expect.poll(() => got.length, WAIT).toBe(2);
    expect(await outboxOf(a)).toEqual([]);
    expect((await listJson<MessageRecord>(b.store, keys.messagePrefix(a.username))).length).toBe(2);
    expect(await listJson(b.store, keys.heldPrefix(a.username))).toEqual([]);
  });

  it('sends nothing, fetches no bundle and queues nothing without a session', async () => {
    const a = world.newClient('tna', { shareProfileKey: true });
    const b = world.newClient('tnb', { shareProfileKey: true });
    await world.signUp(a);
    await world.signUp(b);
    await start(a);
    await start(b);
    const before = a.transport.log.length;
    await a.client.typing(b.username);
    expect(a.transport.log.length).toBe(before);
    expect(bundleGets(a)).toBe(0);
    expect(await outboxOf(a)).toEqual([]);
  });

  it('the switch off on either side means no event', async () => {
    const { a, b } = await chat('ts');
    const got = collect(b);
    await b.client.settings.set({ typing: false });
    await idle(b);
    await a.client.typing(b.username);
    await settle();
    expect(got).toEqual([]);
    await b.client.settings.set({ typing: true });
    await a.client.settings.set({ typing: false });
    await idle(a);
    const posts = sendsTo(a, b.username);
    await a.clock.advance(6_000);
    await a.client.typing(b.username);
    expect(sendsTo(a, b.username)).toBe(posts);
  });

  it('drops a signal older than 10 000 ms by content time', async () => {
    const { a, b } = await chat('tt');
    const got = collect(b);
    await b.clock.advance(10_001);
    await a.client.typing(b.username);
    await settle();
    expect(got).toEqual([]);
  });

  it('a blocked name neither sends nor receives', async () => {
    const { a, b } = await chat('tb');
    const got = collect(b);
    await b.client.contacts.block(a.username);
    await idle(b);
    await a.client.typing(b.username);
    await settle();
    expect(got).toEqual([]);
    const posts = sendsTo(b, a.username);
    await b.client.typing(a.username);
    expect(sendsTo(b, a.username)).toBe(posts);
  });

  it('a request neither sends nor receives', async () => {
    const a = world.newClient('tra', { shareProfileKey: true });
    const b = world.newClient('trb', { shareProfileKey: true });
    await world.signUp(a);
    await world.signUp(b);
    await start(a);
    await start(b);
    await a.client.send(b.username, 'one');
    await expect.poll(async () => (await b.client.requests.list()).length, WAIT).toBe(1);
    const got = collect(b);
    const posts = sendsTo(b, a.username);
    await b.client.typing(a.username);
    expect(sendsTo(b, a.username)).toBe(posts);
    await idle(a);
    await a.client.typing(b.username);
    await settle();
    expect(got).toEqual([]);
  });

  it('a failed send resolves quietly and a later text still decrypts', async () => {
    const { a, b } = await chat('tf');
    a.transport.onRequest((r) => r.method === 'POST' && r.path.includes(`/messages/${b.username}`), 'fail-before');
    await expect(a.client.typing(b.username)).resolves.toBeUndefined();
    expect(await outboxOf(a)).toEqual([]);
    await a.client.send(b.username, 'after');
    await expect.poll(async () => (await msgs(b, a.username)).map((m) => m.body), WAIT).toContain('after');
  });

  it('a forged PreKey typing signal under a trusted name writes nothing and the next real text decrypts', async () => {
    const { a, b } = await chat('tx');
    const got = collect(b);
    const sessionsBefore = JSON.stringify(await loadSessions(b.store, a.username, 1));
    const otpBefore = JSON.stringify(await listJson(b.store, keys.oneTimePreKeyPrefix));
    expect(sessionsBefore).not.toBe('undefined');
    for (let i = 0; i < 4; i++) {
      const mallory = new RawPeer(a.username, 1, { stranger: true });
      const forged = mallory.raw(encodeContent({ id: newMessageId(), t: b.clock.now(), kind: 'typing' }), { bundle: await mallory.bundleOf(b.store) });
      expect(await receive(b, forged, { stranger: true })).toBe('dropped');
    }
    expect(JSON.stringify(await loadSessions(b.store, a.username, 1))).toBe(sessionsBefore);
    expect(JSON.stringify(await listJson(b.store, keys.oneTimePreKeyPrefix))).toBe(otpBefore);
    expect(got).toEqual([]);
    await a.client.send(b.username, 'still readable');
    await expect.poll(async () => (await msgs(b, a.username)).map((m) => m.body), WAIT).toContain('still readable');
    // A stranger name with no record gets no session either.
    const stranger = new RawPeer('nobody_here', 1, { stranger: true });
    const env = stranger.raw(encodeContent({ id: newMessageId(), t: b.clock.now(), kind: 'typing' }), { bundle: await stranger.bundleOf(b.store) });
    expect(await receive(b, env, { stranger: true })).toBe('dropped');
    expect(await loadSessions(b.store, 'nobody_here', 1)).toBeUndefined();
  });
});
