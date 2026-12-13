import { fromBase64Url, deriveDeliveryToken, sha256, toBase64Url } from '@orbit/crypto';
import { DELIVERY_TOKEN_HEADER } from '@orbit/protocol';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { keys, listJson, loadAccount, readJson, type ContactRecord, type OutboxRecord } from '../src/state';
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

const profileKeyOf = async (c: TestClient): Promise<string | undefined> => (await loadAccount(c.store))?.profileKey;
const contactOf = (c: TestClient, u: string): Promise<ContactRecord | undefined> => readJson<ContactRecord>(c.store, keys.contact(u));
const outboxCount = async (c: TestClient): Promise<number> => (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).length;
const bodies = async (c: TestClient, conv: string): Promise<string[]> => (await c.client.messages(conv, { limit: 500 })).map((m) => m.body);
const isRegistration = (r: { method: string; path: string }): boolean => r.method === 'PUT' && r.path === '/v1/account/delivery-token';
const isSealedPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/sealed/messages/${to}`;
const hashOf = (profileKey: string): string => Buffer.from(sha256(deriveDeliveryToken(fromBase64Url(profileKey)))).toString('hex');

async function serverHash(c: TestClient): Promise<string | null> {
  const r = await world.db.pool.query<{ h: Buffer | null }>('SELECT delivery_token_hash AS h FROM accounts WHERE username = $1', [c.username]);
  return r.rows[0]!.h === null ? null : r.rows[0]!.h.toString('hex');
}

/** `b` is a trusted contact of `a` (and holds a's key). */
async function befriend(a: TestClient, b: TestClient): Promise<void> {
  await b.client.send(a.username, 'hi');
  await expect.poll(async () => (await a.client.requests.list()).length, WAIT).toBe(1);
  await a.client.requests.accept(b.username);
  await expect.poll(async () => (await contactOf(b, a.username))?.profileKey, WAIT).toBe(await profileKeyOf(a));
  await expect.poll(() => outboxCount(a), WAIT).toBe(0);
  await expect.poll(() => outboxCount(b), WAIT).toBe(0);
}

describe('profile key rotation', () => {
  it('a rotation interrupted before registration resumes at start()', async () => {
    const a = await signedUp('rr');
    const b = await signedUp('rrb');
    await start(a);
    await start(b);
    await befriend(a, b);
    const oldKey = (await profileKeyOf(a))!;
    expect(await serverHash(a)).toBe(hashOf(oldKey));

    a.transport.onRequest(isRegistration, 'fail-before');
    await a.client.contacts.block('stranger_zed');
    const pending = (await loadAccount(a.store))!;
    expect(pending.rotationPending).toBe(true);
    expect(pending.profileKey).not.toBe(oldKey);
    expect(pending.deliveryTokenRegistered).toBe(false);
    // not shared yet, and the server still holds the old token
    expect(await serverHash(a)).toBe(hashOf(oldKey));
    expect(await outboxCount(a)).toBe(0);

    await a.client.stop();
    const again = world.reopen(a);
    await start(again);
    const done = (await loadAccount(again.store))!;
    expect(done.rotationPending).toBeUndefined();
    expect(done.deliveryTokenRegistered).toBe(true);
    expect(done.profileKey).toBe(pending.profileKey);
    expect(await serverHash(again)).toBe(hashOf(pending.profileKey!));
    await expect.poll(async () => (await contactOf(b, a.username))?.profileKey, WAIT).toBe(pending.profileKey);
    await expect.poll(() => outboxCount(again), WAIT).toBe(0);
    // registered exactly once more
    expect(again.transport.log.filter(isRegistration)).toHaveLength(1);
  });

  it('a crash right after the block batch leaves the rotation pending and start() completes it', async () => {
    const a = await signedUp('rc');
    const b = await signedUp('rcb');
    await start(a);
    await start(b);
    await befriend(a, b);
    const oldKey = (await profileKeyOf(a))!;

    const isBlockBatch = (ops: { type: string; key: string; value?: string }[]): boolean =>
      ops.some((o) => o.key === keys.contact('stranger_zed') && o.type === 'put');
    a.store.failAfterBatch(isBlockBatch);
    await expect(a.client.contacts.block('stranger_zed')).rejects.toThrow('crash');
    const pending = (await loadAccount(a.store))!;
    expect(pending.rotationPending).toBe(true);
    expect(pending.profileKey).not.toBe(oldKey);
    expect(await contactOf(a, 'stranger_zed')).toMatchObject({ state: 'blocked' });
    expect(await serverHash(a)).toBe(hashOf(oldKey));

    await a.client.stop();
    const again = world.reopen(a);
    await start(again);
    expect((await loadAccount(again.store))!.rotationPending).toBeUndefined();
    expect(await serverHash(again)).toBe(hashOf(pending.profileKey!));
    await expect.poll(async () => (await contactOf(b, a.username))?.profileKey, WAIT).toBe(pending.profileKey);
  });

  it('a second device ends with the same profile key and registers nothing', async () => {
    const a1 = await signedUp('rd');
    const b = await signedUp('rdb');
    await start(a1);
    const a2 = await world.addDevice(a1);
    await start(a2);
    await start(b);
    await befriend(a1, b);

    await a1.client.contacts.block('stranger_zed');
    const key = (await profileKeyOf(a1))!;
    await expect.poll(() => profileKeyOf(a2), WAIT).toBe(key);
    const second = (await loadAccount(a2.store))!;
    expect(second.deliveryTokenRegistered).toBe(true);
    expect(a2.transport.log.filter(isRegistration)).toHaveLength(0);
    expect(await serverHash(a1)).toBe(hashOf(key));
    await expect.poll(() => outboxCount(a1), WAIT).toBe(0);
  });
});

describe('linking carries the profile key', () => {
  it('both devices hold one key, the server hash is unchanged, and a contact\'s sealed send still succeeds', async () => {
    const a1 = await signedUp('lk');
    const b = await signedUp('lkb');
    await start(a1);
    await start(b);
    await befriend(a1, b);
    const key = (await profileKeyOf(a1))!;
    const hash = await serverHash(a1);
    expect(hash).toBe(hashOf(key));

    // the new device signs in without the identity and is linked by a1
    const a2 = world.newClient('lk2', { shareProfileKey: true });
    a2.username = a1.username;
    a2.password = a1.password;
    await a2.client.account.login({ username: a2.username, password: a2.password, code: world.nextTotp(a1.totpSecret!) });
    const { code } = await a2.client.link.request();
    await a1.client.devices.approveLink(code);
    expect(await a2.client.link.poll()).toBe('linked');
    const linked = (await loadAccount(a2.store))!;
    expect(linked.profileKey).toBe(key);
    expect(linked.deliveryTokenRegistered).toBe(true);
    expect(linked.profileKeyShared).toBe(true);

    await start(a2);
    expect(await profileKeyOf(a2)).toBe(key);
    expect(a2.transport.log.filter(isRegistration)).toHaveLength(0);
    expect(await serverHash(a1)).toBe(hash);

    const mark = b.transport.log.length;
    await b.client.send(a1.username, 'sealed after link');
    await expect.poll(() => bodies(a1, b.username), WAIT).toContain('sealed after link');
    const sealed = b.transport.log.slice(mark).filter(isSealedPost(a1.username));
    // the first attempt meets the account's new device list (409); the retry is sealed and accepted, never refused for its token
    expect(sealed.map((r) => r.status)).toEqual([409, 204]);
    expect(sealed.at(-1)!.headers?.[DELIVERY_TOKEN_HEADER]).toBe(toBase64Url(deriveDeliveryToken(fromBase64Url(key))));
    await expect.poll(() => bodies(a2, b.username), WAIT).toContain('sealed after link');
  });
});
