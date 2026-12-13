import { deriveDeliveryToken, fromBase64Url, toBase64Url } from '@orbit/crypto';
import { DELIVERY_TOKEN_HEADER } from '@orbit/protocol';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { keys, listJson, loadAccount, readJson, type ContactRecord, type OutboxRecord } from '../src/state';
import type { ClientEvents } from '../src/types';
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

async function signedUp(name: string): Promise<TestClient> {
  const c = world.newClient(name, { shareProfileKey: true });
  await world.signUp(c);
  return c;
}

async function start(c: TestClient): Promise<void> {
  started.push(c);
  const states: string[] = [];
  c.client.on('connection', (e) => states.push(e.state));
  await c.client.start();
  await expect.poll(() => states.at(-1), WAIT).toBe('online');
}

const bodies = async (c: TestClient, conversation: string): Promise<string[]> => (await c.client.messages(conversation, { limit: 500 })).map((m) => m.body);
const contactOf = (c: TestClient, u: string): Promise<ContactRecord | undefined> => readJson<ContactRecord>(c.store, keys.contact(u));
const profileKeyOf = async (c: TestClient): Promise<string> => (await loadAccount(c.store))!.profileKey as string;
const outboxCount = async (c: TestClient): Promise<number> => (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).length;
const tokenOf = (profileKey: string): string => toBase64Url(deriveDeliveryToken(fromBase64Url(profileKey)));
const isSealedPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/sealed/messages/${to}`;
const isAuthPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/messages/${to}`;

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OrbitError);
  expect((err as OrbitError).code).toBe(code);
}

/** Both started; bob has sent alice a first message, which waits in her requests. */
async function requested(name: string): Promise<{ a: TestClient; b: TestClient }> {
  const a = await signedUp(`${name}a`);
  const b = await signedUp(`${name}b`);
  await start(a);
  await start(b);
  await b.client.send(a.username, 'hello from bob');
  await expect.poll(async () => (await a.client.requests.list()).length, WAIT).toBe(1);
  await expect.poll(() => outboxCount(b), WAIT).toBe(0);
  return { a, b };
}

describe('requests: list', () => {
  it('lists requests with messages, newest first, and not a request that only sent a profile key', async () => {
    const a = await signedUp('lsa');
    const b = await signedUp('lsb');
    const c = await signedUp('lsc');
    await start(a);
    await start(b);
    await start(c);
    await b.client.send(a.username, 'one');
    await expect.poll(async () => (await a.client.requests.list()).length, WAIT).toBe(1);
    a.clock.advance(10);
    await c.client.send(a.username, 'two');
    await c.client.send(a.username, 'three');
    await expect.poll(async () => (await a.client.requests.list()).map((r) => `${r.username}:${r.count}`), WAIT).toEqual([`${c.username}:2`, `${b.username}:1`]);
    const list = await a.client.requests.list();
    expect(list.map((r) => r.count)).toEqual([2, 1]);
    expect(list[0]!.last?.body).toBe('three');
    expect(list[1]!.last?.body).toBe('one');
    // messages() reads a request's messages too
    expect(await bodies(a, c.username)).toEqual(['two', 'three']);
    expect(await a.client.conversations()).toEqual([]);
  });
});

describe('requests: accept', () => {
  it('moves the chat into conversations, gives bob alice\'s key, and bob\'s next send is sealed', async () => {
    const { a, b } = await requested('ac');
    const changed: ClientEvents['requestChanged'][] = [];
    a.client.on('requestChanged', (e) => changed.push(e));
    await a.client.requests.accept(b.username);
    expect(changed).toEqual([{ username: b.username }]);
    expect(await a.client.requests.list()).toEqual([]);
    expect((await a.client.conversations()).map((c) => c.username)).toEqual([b.username]);
    const record = (await contactOf(a, b.username))!;
    expect(record.state).toBe('trusted');
    expect(record.requestCount).toBeUndefined();
    expect(record.profileKeySent).toBe(true);

    await expect.poll(async () => (await contactOf(b, a.username))?.profileKey, WAIT).toBe(await profileKeyOf(a));
    await expect.poll(() => outboxCount(a), WAIT).toBe(0);

    const mark = b.transport.log.length;
    await b.client.send(a.username, 'now sealed');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['hello from bob', 'now sealed']);
    const sealed = b.transport.log.slice(mark).filter(isSealedPost(a.username));
    expect(sealed).toHaveLength(1);
    expect(sealed[0]!.headers?.[DELIVERY_TOKEN_HEADER]).toBe(tokenOf(await profileKeyOf(a)));
    expect(b.transport.log.slice(mark).filter(isAuthPost(a.username))).toEqual([]);
  });

  it('is invalid_state for a name that is not an open request, invalid_request for a bad name', async () => {
    const a = await signedUp('aci');
    await rejectsWith(a.client.requests.accept('nobody_here'), 'invalid_state');
    await rejectsWith(a.client.requests.accept('Bad Name!'), 'invalid_request');
    await rejectsWith(a.client.requests.delete('nobody_here'), 'invalid_state');
  });

  it('sending to a request accepts it first', async () => {
    const { a, b } = await requested('sa');
    const changed: ClientEvents['requestChanged'][] = [];
    a.client.on('requestChanged', (e) => changed.push(e));
    await a.client.send(b.username, 'yes, hi');
    expect(changed).toEqual([{ username: b.username }]);
    expect((await contactOf(a, b.username))!.state).toBe('trusted');
    expect(await a.client.requests.list()).toEqual([]);
    await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['hello from bob', 'yes, hi']);
    await expect.poll(async () => (await contactOf(b, a.username))?.profileKey, WAIT).toBe(await profileKeyOf(a));
  });
});

describe('requests: delete', () => {
  it('removes the record, sessions and messages in one batch; a later message is a new request', async () => {
    const { a, b } = await requested('dl');
    const received: ClientEvents['requestReceived'][] = [];
    a.client.on('requestReceived', (e) => received.push(e));
    const changed: ClientEvents['requestChanged'][] = [];
    a.client.on('requestChanged', (e) => changed.push(e));
    await a.client.requests.delete(b.username);
    expect(changed).toEqual([{ username: b.username }]);
    expect(await contactOf(a, b.username)).toBeUndefined();
    expect(await a.client.requests.list()).toEqual([]);
    expect(await a.client.messages(b.username)).toEqual([]);
    expect((await a.store.list(`seen/${b.username}/`)).length).toBe(0);

    // the sessions stay: bob's next message, on his continuing ratchet, still decrypts and is a new request
    expect((await a.store.list(`session/${b.username}/`)).length).toBeGreaterThan(0);
    await b.client.send(a.username, 'again');
    await expect.poll(async () => (await a.client.requests.list()).map((r) => r.last?.body), WAIT).toEqual(['again']);
    expect(received).toEqual([{ username: b.username }]);
  });
});

describe('contacts: block', () => {
  it('blocks a request: keeps only the pin, drops later messages silently, and unblock forgets the name', async () => {
    const { a, b } = await requested('bq');
    const pin = (await contactOf(a, b.username))!.identityKey;
    const changed: ClientEvents['requestChanged'][] = [];
    a.client.on('requestChanged', (e) => changed.push(e));
    await a.client.contacts.block(b.username);
    expect(changed).toEqual([{ username: b.username }]);
    expect(await a.client.contacts.blocked()).toEqual([b.username]);
    const record = (await contactOf(a, b.username))!;
    expect(record).toMatchObject({ state: 'blocked', identityKey: pin, lastMessage: null, heldCount: 0 });
    expect(record.profileKey).toBeUndefined();
    expect(await a.client.requests.list()).toEqual([]);
    expect(await a.client.messages(b.username)).toEqual([]);
    expect((await a.store.list(`session/${b.username}/`)).length).toBe(0);

    const events: string[] = [];
    a.client.on('undecryptable', () => events.push('undecryptable'));
    a.client.on('requestReceived', () => events.push('request'));
    await b.client.send(a.username, 'let me in');
    await expect.poll(() => outboxCount(b), WAIT).toBe(0);
    expect(await a.client.messages(b.username)).toEqual([]);
    expect(events).toEqual([]);
    expect((await contactOf(a, b.username))!.state).toBe('blocked');

    await a.client.contacts.unblock(b.username);
    expect(await contactOf(a, b.username)).toBeUndefined();
    expect(await a.client.contacts.blocked()).toEqual([]);
    await rejectsWith(a.client.contacts.unblock(b.username), 'invalid_state');
  });

  it('blocks a trusted contact: its sealed send gets 401 and falls back, alice drops it; carol gets the new key', async () => {
    const a = await signedUp('bta');
    const b = await signedUp('btb');
    const c = await signedUp('btc');
    await start(a);
    await start(b);
    await start(c);
    for (const peer of [b, c]) {
      await peer.client.send(a.username, `hi from ${peer === b ? 'bob' : 'carol'}`);
      await expect.poll(async () => (await a.client.requests.list()).some((r) => r.username === peer.username), WAIT).toBe(true);
      await a.client.requests.accept(peer.username);
      await expect.poll(async () => (await contactOf(peer, a.username))?.profileKey, WAIT).toBe(await profileKeyOf(a));
    }
    await expect.poll(() => outboxCount(a), WAIT).toBe(0);
    const oldKey = await profileKeyOf(a);

    await a.client.contacts.block(b.username);
    const newKey = await profileKeyOf(a);
    expect(newKey).not.toBe(oldKey);
    const account = (await loadAccount(a.store))!;
    expect(account.rotationPending).toBeUndefined();
    expect(account.deliveryTokenRegistered).toBe(true);
    const row = await world.db.pool.query<{ h: Buffer }>('SELECT delivery_token_hash AS h FROM accounts WHERE username = $1', [a.username]);
    expect(row.rows[0]!.h.length).toBe(32);

    // carol (trusted) receives the new key and her next send is sealed under the new token
    await expect.poll(async () => (await contactOf(c, a.username))?.profileKey, WAIT).toBe(newKey);
    await expect.poll(() => outboxCount(a), WAIT).toBe(0);
    const carolMark = c.transport.log.length;
    await c.client.send(a.username, 'carol again');
    await expect.poll(() => bodies(a, c.username), WAIT).toEqual(['hi from carol', 'carol again']);
    const carolSealed = c.transport.log.slice(carolMark).filter(isSealedPost(a.username));
    expect(carolSealed).toHaveLength(1);
    expect(carolSealed[0]!.status).toBe(204);
    expect(carolSealed[0]!.headers?.[DELIVERY_TOKEN_HEADER]).toBe(tokenOf(newKey));

    // bob still holds the old key: his sealed send is refused, falls back, and alice drops it
    expect((await contactOf(b, a.username))?.profileKey).toBe(oldKey);
    const bobMark = b.transport.log.length;
    await b.client.send(a.username, 'bob after block');
    await expect.poll(() => outboxCount(b), WAIT).toBe(0);
    const window = b.transport.log.slice(bobMark);
    expect(window.filter(isSealedPost(a.username)).map((r) => r.status)).toEqual([401]);
    expect(window.filter(isAuthPost(a.username))).toHaveLength(1);
    expect(await bodies(a, b.username)).toEqual([]);
    expect(await a.client.conversations().then((l) => l.map((x) => x.username))).toEqual([c.username]);
  });

  it('deletes outbox entries addressed to the blocked name, a queued profile_key included', async () => {
    const a = await signedUp('bo');
    const b = await signedUp('bob');
    const c = await signedUp('boc');
    // The key goes out once its token is registered: start (registers) and stop, so that the sends below stay queued.
    await start(a);
    await a.client.stop();
    await a.client.send(b.username, 'queued to bob');
    await a.client.send(c.username, 'queued to carol');
    expect((await listJson<OutboxRecord>(a.store, keys.outboxPrefix)).map((e) => e.value.to).sort()).toEqual(
      [b.username, b.username, c.username, c.username].sort(),
    );
    await a.client.contacts.block(b.username);
    const left = await listJson<OutboxRecord>(a.store, keys.outboxPrefix);
    expect(left.some((e) => e.value.to === b.username)).toBe(false);
    expect(left.filter((e) => e.value.to === c.username)).toHaveLength(2);
    expect(await a.client.messages(b.username)).toEqual([]);
  });

  it('blocks a changed contact and refuses the own name', async () => {
    const a = await signedUp('bc');
    const b = await signedUp('bcb');
    await a.client.send(b.username, 'x');
    const rec = (await contactOf(a, b.username))!;
    await a.store.batch([{ type: 'put', key: keys.contact(b.username), value: JSON.stringify({ ...rec, identityKey: 'pinnedkey', state: 'changed', changedKey: 'newkey', heldCount: 2 }) }]);
    await a.client.contacts.block(b.username);
    expect(await contactOf(a, b.username)).toMatchObject({ state: 'blocked', identityKey: 'pinnedkey', changedKey: null, heldCount: 0 });
    await rejectsWith(a.client.contacts.block(a.username), 'invalid_request');
    await rejectsWith(a.client.send(b.username, 'blocked now'), 'invalid_state');
  });
});
