import { deriveDeliveryToken, fromBase64Url, identityFromPrivateKey, sha256, toBase64Url } from '@orbit/crypto';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { keys, listJson, loadAccount, put, readJson, type ContactRecord, type OutboxRecord } from '../src/state';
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

async function serverHash(c: TestClient): Promise<Buffer | null> {
  const r = await world.db.pool.query<{ h: Buffer | null }>('SELECT delivery_token_hash AS h FROM accounts WHERE username = $1', [c.username]);
  return r.rows[0]!.h;
}

async function profileKeyOf(c: TestClient): Promise<string | undefined> {
  return (await loadAccount(c.store))?.profileKey;
}

function hashOf(profileKey: string): string {
  return Buffer.from(sha256(deriveDeliveryToken(fromBase64Url(profileKey)))).toString('hex');
}

async function outboxKinds(c: TestClient): Promise<(string | undefined)[]> {
  return (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value.kind);
}

async function pinOf(c: TestClient): Promise<string> {
  const a = (await loadAccount(c.store))!;
  return toBase64Url(identityFromPrivateKey(fromBase64Url(a.identityPrivateKey)).signing.publicKey);
}

function pinned(username: string, identityKey: string): ContactRecord {
  return { v: 1, username, identityKey, state: 'trusted', changedKey: null, listVersion: 0, deviceIds: [], heldCount: 0, nextHeld: 0, lastMessage: null, updatedAt: 5 };
}

const isRegistration = (r: { method: string; path: string }): boolean => r.method === 'PUT' && r.path === '/v1/account/delivery-token';
const isSend = (r: { method: string; path: string }): boolean => r.method === 'POST' && r.path.startsWith('/v1/messages/');

describe('profile key lifecycle', () => {
  it('generates a profile key at start and registers the hash of its delivery token', async () => {
    const a = await signedUp('pk');
    expect(await profileKeyOf(a)).toBeUndefined();
    await start(a);
    const key = (await profileKeyOf(a))!;
    expect(fromBase64Url(key)).toHaveLength(32);
    expect((await loadAccount(a.store))!.deliveryTokenRegistered).toBe(true);
    expect((await serverHash(a))!.toString('hex')).toBe(hashOf(key));
  });

  it('a restart does not register again; a contact that was not sent the key yet gets it once', async () => {
    const a = await signedUp('pk');
    const b = await signedUp('pkb');
    await start(b);
    await start(a);
    await a.store.batch([put(keys.contact(b.username), pinned(b.username, await pinOf(b)))]);
    await a.client.stop();
    const key = await profileKeyOf(a);
    const again = world.reopen(a);
    await start(again);
    // nothing is registered twice; the contact added after the first start is shared with now
    expect(again.transport.log.filter(isRegistration)).toHaveLength(0);
    expect(await profileKeyOf(again)).toBe(key);
    await expect.poll(async () => (await readJson<ContactRecord>(b.store, keys.contact(a.username)))?.profileKey, WAIT).toBe(key);
    await expect.poll(() => outboxKinds(again), WAIT).toEqual([]);
    await again.client.stop();
    const third = world.reopen(again);
    await start(third);
    expect(third.transport.log.filter(isRegistration)).toHaveLength(0);
    expect(await outboxKinds(third)).toEqual([]);
    expect(third.transport.log.filter(isSend)).toHaveLength(0);
  });

  it('the first send to a stranger queues profile_key before the text, and the recipient stores the key', async () => {
    const a = await signedUp('pa');
    const b = await signedUp('pb');
    // The key goes out once its token is registered: start (registers) and stop, so that the send below stays queued.
    await start(a);
    await a.client.stop();
    await a.client.send(b.username, 'hello');
    const entries = await listJson<OutboxRecord>(a.store, keys.outboxPrefix);
    expect(entries.map((e) => e.value.kind)).toEqual(['profile_key', undefined]);
    expect(entries[0]!.value.to).toBe(b.username);
    expect(entries[0]!.value.legs).toHaveLength(1);
    expect(entries[0]!.value.legs[0]!.syncTo).toBeUndefined();

    await start(a);
    await start(b);
    await expect.poll(async () => (await readJson<ContactRecord>(b.store, keys.contact(a.username)))?.profileKey, WAIT).toBe(await profileKeyOf(a));
    await expect.poll(async () => (await b.client.messages(a.username)).map((m) => m.body), WAIT).toEqual(['hello']);
    await expect.poll(() => outboxKinds(a), WAIT).toEqual([]);
    // no message and no sync entry for the key: only one message record on alice's side
    expect((await a.client.messages(b.username)).map((m) => m.body)).toEqual(['hello']);
    // a second message does not repeat the key
    await a.client.send(b.username, 'again');
    expect(await outboxKinds(a)).toEqual([undefined]);
  });

  it('an upgraded store shares the key with each pinned contact exactly once', async () => {
    const a = await signedUp('up');
    const b = await signedUp('upb');
    const c = await signedUp('upc');
    await a.store.batch([
      put(keys.contact(b.username), pinned(b.username, await pinOf(b))),
      put(keys.contact(c.username), pinned(c.username, await pinOf(c))),
    ]);
    await start(b);
    await start(c);
    await start(a);
    const key = await profileKeyOf(a);
    for (const peer of [b, c]) {
      await expect.poll(async () => (await readJson<ContactRecord>(peer.store, keys.contact(a.username)))?.profileKey, WAIT).toBe(key);
    }
    await expect.poll(() => outboxKinds(a), WAIT).toEqual([]);
    const sends = a.transport.log.filter(isSend).length;
    await a.client.stop();
    const again = world.reopen(a);
    await start(again);
    expect(await outboxKinds(again)).toEqual([]);
    expect(again.transport.log.filter(isSend)).toHaveLength(0);
    expect(sends).toBeGreaterThanOrEqual(2);
  });

  it('a registration that fails on the network is retried at the next start', async () => {
    const a = await signedUp('rt');
    // Fails at the start and at the first connection.
    a.transport.onRequest(isRegistration, 'fail-before', 2);
    await start(a);
    const key = await profileKeyOf(a);
    expect(key).toBeDefined();
    expect((await loadAccount(a.store))!.deliveryTokenRegistered).not.toBe(true);
    expect(await serverHash(a)).toBeNull();
    await a.client.stop();
    const again = world.reopen(a);
    await start(again);
    expect(await profileKeyOf(again)).toBe(key);
    expect((await loadAccount(again.store))!.deliveryTokenRegistered).toBe(true);
    expect((await serverHash(again))!.toString('hex')).toBe(hashOf(key!));
  });

  it('a registration that failed at start is retried when the connection comes up, then the key is shared', async () => {
    const a = await signedUp('rr');
    const b = await signedUp('rrb');
    await a.store.batch([put(keys.contact(b.username), pinned(b.username, await pinOf(b)))]);
    // Offline start: the registration fails once; a chat begun meanwhile does not hand the key out unregistered.
    a.transport.onRequest(isRegistration, 'fail-before');
    await a.client.send(b.username, 'queued while unregistered');
    expect(await outboxKinds(a)).toEqual([undefined]);
    expect((await readJson<ContactRecord>(a.store, keys.contact(b.username)))!.profileKeySent).not.toBe(true);
    await start(b);
    await start(a);
    await expect.poll(async () => (await loadAccount(a.store))!.deliveryTokenRegistered, WAIT).toBe(true);
    const key = (await profileKeyOf(a))!;
    expect((await serverHash(a))!.toString('hex')).toBe(hashOf(key));
    await expect.poll(async () => (await readJson<ContactRecord>(b.store, keys.contact(a.username)))?.profileKey, WAIT).toBe(key);
    await expect.poll(async () => (await b.client.messages(a.username)).map((m) => m.body), WAIT).toEqual(['queued while unregistered']);
    expect((await readJson<ContactRecord>(a.store, keys.contact(b.username)))!.profileKeySent).toBe(true);
  });

  it('a pending rotation that failed to register is finished when the connection comes up', async () => {
    const a = await signedUp('rf');
    await start(a);
    await a.client.stop();
    a.transport.onRequest(isRegistration, 'fail-before', 2);
    await a.client.contacts.block('stranger_zed');
    expect((await loadAccount(a.store))!.rotationPending).toBe(true);
    await start(a);
    await expect.poll(async () => (await loadAccount(a.store))!.rotationPending, WAIT).toBeUndefined();
    expect((await loadAccount(a.store))!.deliveryTokenRegistered).toBe(true);
    expect((await serverHash(a))!.toString('hex')).toBe(hashOf((await profileKeyOf(a))!));
  });

  it('after recoverFinish the same profile key is registered again at the next start', async () => {
    const a = world.newClient('rc', { shareProfileKey: true });
    const { recoveryCode } = await world.signUp(a);
    await start(a);
    const key = (await profileKeyOf(a))!;
    expect((await serverHash(a))!.toString('hex')).toBe(hashOf(key));
    await a.client.account.logout();

    const { totp } = await a.client.account.recoverBegin({ username: a.username, recoveryCode });
    await a.client.account.recoverFinish({ password: 'new-' + a.password, code: world.nextTotp(totp.secret) });
    // the reset cleared the server's hash; the store keeps the key but no longer claims it is registered
    expect(await serverHash(a)).toBeNull();
    const after = (await loadAccount(a.store))!;
    expect(after.profileKey).toBe(key);
    expect(after.deliveryTokenRegistered).toBe(false);

    await a.client.stop();
    const again = world.reopen(a);
    await start(again);
    expect(await profileKeyOf(again)).toBe(key);
    expect((await serverHash(again))!.toString('hex')).toBe(hashOf(key));
  });
});
