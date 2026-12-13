import { deriveDeliveryToken, fromBase64Url, randomBytes, toBase64Url } from '@orbit/crypto';
import { DELIVERY_TOKEN_HEADER } from '@orbit/protocol';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { keys, listJson, loadAccount, put, readJson, type ContactRecord, type OutboxRecord } from '../src/state';
import type { TransportResponse } from '../src/types';
import type { LogEntry } from './helpers/controlled-transport';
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

async function signedUp(name: string): Promise<TestClient> {
  const c = world.newClient(name, { shareProfileKey: true });
  await world.signUp(c);
  return c;
}

async function bodies(c: TestClient, conversation: string): Promise<string[]> {
  return (await c.client.messages(conversation, { limit: 500 })).map((m) => m.body);
}

async function outboxCount(c: TestClient): Promise<number> {
  return (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).length;
}

async function contactOf(c: TestClient, of: string): Promise<ContactRecord | undefined> {
  return readJson<ContactRecord>(c.store, keys.contact(of));
}

async function profileKeyOf(c: TestClient): Promise<string> {
  return (await loadAccount(c.store))!.profileKey as string;
}

function tokenOf(profileKey: string): string {
  return toBase64Url(deriveDeliveryToken(fromBase64Url(profileKey)));
}

const isSealedTo = (to: string) => (r: { method: string; path: string }) => r.path.startsWith('/v1/sealed/') && r.path.endsWith(`/${to}`);
const isSealedPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/sealed/messages/${to}`;
const isAuthPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/messages/${to}`;
const isBundleOf = (of: string) => (r: { method: string; path: string }) => r.method === 'GET' && r.path === `/v1/bundles/${of}`;

function reply(status: number, error?: string): { respond: TransportResponse } {
  return { respond: { status, body: error === undefined ? {} : { error } } };
}

const PRE = ['hi alice', 'warm'];

/** Bob has sent alice a first message, so alice holds bob's profile key and a session with him. */
async function exchanged(name: string): Promise<{ a: TestClient; b: TestClient }> {
  const a = await signedUp(`${name}a`);
  const b = await signedUp(`${name}b`);
  await start(a);
  await start(b);
  await b.client.send(a.username, 'hi alice');
  await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['hi alice']);
  await expect.poll(async () => (await contactOf(a, b.username))?.profileKey, WAIT).toBe(await profileKeyOf(b));
  await expect.poll(() => outboxCount(b), WAIT).toBe(0);
  // alice's first send also carries her profile key; after this one the outbox is quiet and only texts go out
  await a.client.send(b.username, 'warm');
  await expect.poll(() => bodies(b, a.username), WAIT).toEqual(PRE);
  await expect.poll(() => outboxCount(a), WAIT).toBe(0);
  return { a, b };
}

describe('sealed routing', () => {
  it('a contact whose profile key is held gets sealed bundle fetches and sends without a session token', async () => {
    const a = await signedUp('sra');
    const b = await signedUp('srb');
    await start(a);
    await start(b);
    // alice holds bob's key and pin, but has no session with him: the first send fetches his bundle.
    const bobKey = await profileKeyOf(b);
    const bobAccount = (await loadAccount(b.store))!;
    const pin = toBase64Url((await import('@orbit/crypto')).identityFromPrivateKey(fromBase64Url(bobAccount.identityPrivateKey)).signing.publicKey);
    await a.store.batch([
      put(keys.contact(b.username), {
        v: 1,
        username: b.username,
        identityKey: pin,
        state: 'trusted',
        changedKey: null,
        listVersion: 0,
        deviceIds: [],
        heldCount: 0,
        nextHeld: 0,
        lastMessage: null,
        updatedAt: 5,
        profileKey: bobKey,
        profileKeySent: true,
      } satisfies ContactRecord),
    ]);
    const from = a.transport.log.length;
    await a.client.send(b.username, 'sealed hello');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['sealed hello']);
    await expect.poll(() => outboxCount(a), WAIT).toBe(0);

    const toBob = a.transport.log.slice(from).filter(isSealedTo(b.username));
    expect(toBob.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /v1/sealed/bundles/${b.username}`, `POST /v1/sealed/messages/${b.username}`]);
    for (const r of toBob) {
      expect(r.authorized).toBe(false);
      expect(r.headers?.[DELIVERY_TOKEN_HEADER]).toBe(tokenOf(bobKey));
      expect(r.status).toBeLessThan(300);
    }
    expect(a.transport.log.slice(from).filter(isBundleOf(b.username))).toEqual([]);
    expect(a.transport.log.slice(from).filter(isAuthPost(b.username))).toEqual([]);
  });

  it('a contact without a held profile key still goes on the authenticated route', async () => {
    const a = await signedUp('nka');
    const b = await signedUp('nkb');
    await start(a);
    await start(b);
    await a.client.send(b.username, 'plain');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['plain']);
    expect(a.transport.log.filter(isSealedTo(b.username))).toEqual([]);
    const post = a.transport.log.filter(isAuthPost(b.username));
    expect(post.length).toBeGreaterThan(0);
    expect(post.every((r) => r.authorized)).toBe(true);
  });

  it('sync legs to the own second device stay on the authenticated route (a sealed send needs every device)', async () => {
    const { a, b } = await exchanged('sy');
    const a2 = await world.addDevice(a);
    await start(a2);
    const mark = a.transport.log.length;
    await a.client.send(b.username, 'copy me');
    await expect.poll(() => bodies(b, a.username), WAIT).toContain('copy me');
    await expect.poll(() => bodies(a2, b.username), WAIT).toContain('copy me');
    await expect.poll(() => outboxCount(a), WAIT).toBe(0);
    const window = a.transport.log.slice(mark);
    expect(window.filter(isSealedTo(a.username))).toEqual([]);
    expect(window.filter(isAuthPost(a.username))).toHaveLength(1);
    expect(window.filter(isSealedPost(b.username))).toHaveLength(1);
  });

  it('401 falls back once: the queued message goes on the authenticated route and the key is dropped', async () => {
    const { a, b } = await exchanged('fb');
    await a.client.send(b.username, 'first');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual([...PRE, 'first']);
    await expect.poll(() => outboxCount(a), WAIT).toBe(0);
    expect((await contactOf(a, b.username))?.profileKey).toBeDefined();

    // bob registers a new token (as after a block with key rotation)
    await b.core.api.putDeliveryToken(randomBytes(16));
    const mark = a.transport.log.length;
    const { id } = await a.client.send(b.username, 'second');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual([...PRE, 'first', 'second']);
    await expect.poll(() => outboxCount(a), WAIT).toBe(0);

    const window = a.transport.log.slice(mark);
    const sealed = window.filter(isSealedTo(b.username));
    expect(sealed).toHaveLength(1);
    expect(sealed[0]!.status).toBe(401);
    const auth = window.filter(isAuthPost(b.username));
    expect(auth).toHaveLength(1);
    expect(auth[0]!.authorized).toBe(true);
    expect(auth[0]!.body).toEqual(sealed[0]!.body);
    expect((await contactOf(a, b.username))?.profileKey).toBeUndefined();
    expect((await a.client.messages(b.username, { limit: 50 })).find((m) => m.id === id)?.status).toBe('sent');

    // the next send is authenticated from the start
    const again = a.transport.log.length;
    await a.client.send(b.username, 'third');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual([...PRE, 'first', 'second', 'third']);
    expect(a.transport.log.slice(again).filter(isSealedTo(b.username))).toEqual([]);
    expect(a.transport.log.slice(again).filter(isAuthPost(b.username))).toHaveLength(1);
  });

  it('a sealed bundle fetch that answers 401 falls back to the authenticated bundle', async () => {
    const a = await signedUp('bfa');
    const b = await signedUp('bfb');
    await start(a);
    await start(b);
    const bobAccount = (await loadAccount(b.store))!;
    const { identityFromPrivateKey } = await import('@orbit/crypto');
    const pin = toBase64Url(identityFromPrivateKey(fromBase64Url(bobAccount.identityPrivateKey)).signing.publicKey);
    await a.store.batch([
      put(keys.contact(b.username), {
        v: 1, username: b.username, identityKey: pin, state: 'trusted', changedKey: null, listVersion: 0, deviceIds: [],
        heldCount: 0, nextHeld: 0, lastMessage: null, updatedAt: 5, profileKey: toBase64Url(randomBytes(32)), profileKeySent: true,
      } satisfies ContactRecord),
    ]);
    const mark = a.transport.log.length;
    await a.client.send(b.username, 'via bundle fallback');
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['via bundle fallback']);
    const window = a.transport.log.slice(mark);
    expect(window.filter(isSealedTo(b.username))).toHaveLength(1);
    expect(window.filter(isBundleOf(b.username))).toHaveLength(1);
    expect(window.filter(isAuthPost(b.username))).toHaveLength(1);
    expect((await contactOf(a, b.username))?.profileKey).toBeUndefined();
  });

  it('a network failure on a sealed send keeps the profile key and the route', async () => {
    const { a, b } = await exchanged('nf');
    a.transport.onRequest(isSealedPost(b.username), 'fail-before');
    const mark = a.transport.log.length;
    const { id } = await a.client.send(b.username, 'later');
    await expect.poll(() => a.transport.log.slice(mark).filter(isSealedPost(b.username)).length, WAIT).toBe(1);
    await expect.poll(async () => (await a.client.messages(b.username, { limit: 50 })).find((m) => m.id === id)?.reason, WAIT).toBe('network');
    expect((await contactOf(a, b.username))?.profileKey).toBe(await profileKeyOf(b));
    await a.clock.advance(5_000);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual([...PRE, 'later']);
    const window = a.transport.log.slice(mark);
    expect(window.filter(isSealedPost(b.username))).toHaveLength(2);
    expect(window.filter(isAuthPost(b.username))).toEqual([]);
    expect((await contactOf(a, b.username))?.profileKey).toBe(await profileKeyOf(b));
  });

  it('a 404 on the authenticated fallback fails the message as unknown_recipient', async () => {
    const { a, b } = await exchanged('nf4');
    a.transport.onRequest(isSealedPost(b.username), reply(401, 'bad_delivery_token'));
    a.transport.onRequest(isAuthPost(b.username), reply(404));
    const { id } = await a.client.send(b.username, 'nobody home');
    await expect
      .poll(async () => (await a.client.messages(b.username, { limit: 50 })).find((m) => m.id === id), WAIT)
      .toMatchObject({ status: 'failed', reason: 'unknown_recipient' });
    expect((await contactOf(a, b.username))?.profileKey).toBeUndefined();
  });

  it('a sealed 401 that is not bad_delivery_token never signs out: the message is rejected', async () => {
    const { a, b } = await exchanged('nu');
    let signedOut = 0;
    a.client.on('signedOut', () => (signedOut += 1));
    a.transport.onRequest(isSealedPost(b.username), reply(401, 'invalid_credentials'));
    const mark = a.transport.log.length;
    const { id } = await a.client.send(b.username, 'odd');
    await expect
      .poll(async () => (await a.client.messages(b.username, { limit: 50 })).find((m) => m.id === id), WAIT)
      .toMatchObject({ status: 'failed', reason: 'rejected' });
    expect(signedOut).toBe(0);
    expect((await loadAccount(a.store))?.token).not.toBeNull();
    expect(a.transport.log.slice(mark).filter(isAuthPost(b.username))).toEqual([]);
    // the loop still runs: the next message is delivered
    await a.client.send(b.username, 'after');
    await expect.poll(() => bodies(b, a.username), WAIT).toContain('after');
    // a sealed bundle fetch with such an answer is also never an unauthorized
    const entries: LogEntry[] = a.transport.log.slice(mark);
    expect(entries.some((r) => r.status === 401 && r.authorized)).toBe(false);
  });
});
