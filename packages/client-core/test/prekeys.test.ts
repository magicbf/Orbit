import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { ensurePreKeys } from '../src/prekeys';
import { keys, listJson, loadAccount, put, type OneTimePreKeyRecord, type SignedPreKeyRecord } from '../src/state';
import { createWorld, type TestClient, type World } from './helpers/world';

const DAY = 86_400_000;
const ROTATE = 604_800_000;

let world: World;

beforeAll(async () => {
  world = await createWorld();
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

async function signedUp(): Promise<TestClient> {
  const c = world.newClient();
  await world.signUp(c);
  return c;
}

function run(c: TestClient): Promise<void> {
  return c.core.queue.run(() => ensurePreKeys(c.core));
}

const isPutKeys = (r: { method: string; path: string }): boolean => r.method === 'PUT' && r.path === '/v1/keys';

/** Leaves `keep` one-time prekeys (the lowest ids) on the server for the client's device. */
async function leaveOnServer(c: TestClient, keep: number): Promise<void> {
  await world.db.pool.query(
    `DELETE FROM one_time_prekeys WHERE account_id = (SELECT id FROM accounts WHERE username = $1) AND id NOT IN (
       SELECT id FROM one_time_prekeys WHERE account_id = (SELECT id FROM accounts WHERE username = $1) ORDER BY id LIMIT $2)`,
    [c.username, keep],
  );
}

async function storedOtps(c: TestClient): Promise<OneTimePreKeyRecord[]> {
  return (await listJson<OneTimePreKeyRecord>(c.store, keys.oneTimePreKeyPrefix)).map((e) => e.value);
}

async function storedSigned(c: TestClient): Promise<SignedPreKeyRecord[]> {
  return (await listJson<SignedPreKeyRecord>(c.store, keys.signedPreKeyPrefix)).map((e) => e.value);
}

/** The signed prekey id the server hands to a sender, read through another account's token. */
async function servedSignedId(c: TestClient): Promise<number> {
  const other = await signedUp();
  const bundle = await other.core.api.bundle(c.username);
  const device = bundle.devices[0];
  if (device === undefined) throw new Error('no device in bundle');
  return device.signedPreKey.id;
}

describe('one-time prekeys', () => {
  it('tops up when low', async () => {
    const c = await signedUp();
    await leaveOnServer(c, 5);
    expect(await c.core.api.keyCount()).toBe(5);
    await run(c);
    expect(await c.core.api.keyCount()).toBe(85);
    const stored = await storedOtps(c);
    expect(stored).toHaveLength(180);
    const fresh = stored.filter((k) => k.id > 100).map((k) => k.id);
    expect(fresh).toEqual(Array.from({ length: 80 }, (_, i) => 101 + i));
    expect((await loadAccount(c.store))?.nextOneTimePreKeyId).toBe(181);
  });

  it('does nothing when enough', async () => {
    const c = await signedUp();
    const before = await c.store.snapshot();
    const n = c.transport.log.length;
    await run(c);
    expect(c.transport.log.slice(n).filter(isPutKeys)).toHaveLength(0);
    expect(await c.store.snapshot()).toEqual(before);
  });

  it('does not top up at exactly the low-water mark', async () => {
    const c = await signedUp();
    await leaveOnServer(c, 20);
    const n = c.transport.log.length;
    await run(c);
    expect(c.transport.log.slice(n).filter(isPutKeys)).toHaveLength(0);
    expect(await c.core.api.keyCount()).toBe(20);
  });

  it('keys are stored before the upload', async () => {
    const c = await signedUp();
    await leaveOnServer(c, 5);
    c.transport.onRequest(isPutKeys, 'fail-before');
    await rejectsWith(run(c), 'network');
    const afterFail = (await storedOtps(c)).filter((k) => k.id > 100);
    expect(afterFail.map((k) => k.id)).toEqual(Array.from({ length: 80 }, (_, i) => 101 + i));
    expect(await c.core.api.keyCount()).toBe(5);
    // The counter moved with the keys, so the retry cannot reuse an id.
    expect((await loadAccount(c.store))?.nextOneTimePreKeyId).toBe(181);

    await run(c);
    expect(await c.core.api.keyCount()).toBe(85);
    const all = (await storedOtps(c)).map((k) => k.id);
    expect(all).toHaveLength(260);
    expect(new Set(all).size).toBe(260);
    expect(Math.max(...all)).toBe(260);
  });

  it('a lost reply does not make the next top-up a duplicate', async () => {
    const c = await signedUp();
    await leaveOnServer(c, 5);
    c.transport.onRequest(isPutKeys, 'fail-after');
    await rejectsWith(run(c), 'network');
    // The server holds ids 101..180 now (count 85, not low): nothing more to do.
    expect(await c.core.api.keyCount()).toBe(85);
    await leaveOnServer(c, 5);
    await run(c);
    expect(await c.core.api.keyCount()).toBe(85);
  });

  it('throws not_signed_in without a token', async () => {
    const c = world.newClient();
    await rejectsWith(run(c), 'not_signed_in');
  });

  it('does nothing while the login steps are open', async () => {
    const c = await signedUp();
    const account = await loadAccount(c.store);
    await c.store.batch([put(keys.account, { ...account!, setup: 'keys' })]);
    const n = c.transport.log.length;
    await run(c);
    expect(c.transport.log.length).toBe(n);
  });
});

describe('signed prekey', () => {
  it('rotates after 7 days', async () => {
    const c = await signedUp();
    expect(await servedSignedId(c)).toBe(1);
    await c.clock.advance(ROTATE + 1);
    await run(c);
    expect(await servedSignedId(c)).toBe(2);
    const signed = await storedSigned(c);
    expect(signed.map((k) => k.id)).toEqual([1, 2]);
    expect(signed[0]!.retiredAt).toBe(c.clock.now());
    expect(signed[1]!.retiredAt).toBeNull();
    expect((await loadAccount(c.store))?.nextSignedPreKeyId).toBe(3);
  });

  it('does not rotate at exactly 7 days', async () => {
    const c = await signedUp();
    await c.clock.advance(ROTATE);
    await run(c);
    expect((await storedSigned(c)).map((k) => k.id)).toEqual([1]);
  });

  it('keeps the old signed prekey private key after rotation', async () => {
    const c = await signedUp();
    const [old] = await storedSigned(c);
    await c.clock.advance(8 * DAY);
    await run(c);
    const kept = (await storedSigned(c)).find((k) => k.id === old!.id);
    expect(kept).toBeDefined();
    expect(kept!.privateKey).toBe(old!.privateKey);
    expect(kept!.publicKey).toBe(old!.publicKey);
  });

  it('prunes after 31 days', async () => {
    const c = await signedUp();
    await c.clock.advance(8 * DAY);
    await run(c); // id 1 retired now, id 2 current
    const retiredAt = c.clock.now();
    await c.clock.advance(31 * DAY);
    await run(c);
    // Exactly 31 days after the retirement the record is still kept.
    expect((await storedSigned(c)).some((k) => k.id === 1)).toBe(true);
    expect(c.clock.now() - retiredAt).toBe(31 * DAY);
    await c.clock.advance(1);
    await run(c);
    const signed = await storedSigned(c);
    expect(signed.some((k) => k.id === 1)).toBe(false);
    expect(signed.filter((k) => k.retiredAt === null)).toHaveLength(1);
    expect(signed.at(-1)!.retiredAt).toBeNull();
  });

  it('prunes in its own batch when nothing else is written', async () => {
    const c = await signedUp();
    await c.clock.advance(8 * DAY);
    await run(c);
    const [old] = await storedSigned(c);
    await c.store.batch([put(keys.signedPreKey(old!.id), { ...old!, retiredAt: c.clock.now() - 31 * DAY - 1 })]);
    const batches = c.store.batches.length;
    const n = c.transport.log.length;
    await run(c);
    expect(c.store.batches.length).toBe(batches + 1);
    expect(c.store.batches.at(-1)!.every((op) => op.type === 'del')).toBe(true);
    expect(c.transport.log.slice(n).filter(isPutKeys)).toHaveLength(0);
    expect((await storedSigned(c)).map((k) => k.id)).toEqual([2]);
  });

  it('rotation upload failure retries the same key', async () => {
    const c = await signedUp();
    await c.clock.advance(ROTATE + 1);
    c.transport.onRequest(isPutKeys, 'fail-before');
    await rejectsWith(run(c), 'network');
    const stored = await storedSigned(c);
    expect(stored.map((k) => k.id)).toEqual([1, 2]);
    expect(await servedSignedId(c)).toBe(1);

    await run(c);
    expect((await storedSigned(c)).map((k) => k.id)).toEqual([1, 2]);
    expect(await servedSignedId(c)).toBe(2);
    expect((await storedSigned(c))[1]).toEqual(stored[1]);
    // Settled: a further call changes nothing.
    const n = c.transport.log.length;
    await run(c);
    expect(c.transport.log.slice(n).filter(isPutKeys)).toHaveLength(0);
  });

  it('a failed signed prekey upload does not hold back the one-time prekey top-up', async () => {
    const c = await signedUp();
    await c.clock.advance(ROTATE + 1);
    await leaveOnServer(c, 5);
    c.transport.onRequest((q) => isPutKeys(q) && (q.body as { signedPreKey?: unknown }).signedPreKey !== undefined, 'fail-before');
    await rejectsWith(run(c), 'network');
    expect(await c.core.api.keyCount()).toBe(85);
    expect(await servedSignedId(c)).toBe(1);

    // The next run uploads the stored signed prekey only.
    const n = c.transport.log.length;
    await run(c);
    expect(await servedSignedId(c)).toBe(2);
    expect(c.transport.log.slice(n).filter(isPutKeys)).toHaveLength(1);
  });

  it('a retry after a lost reply is harmless', async () => {
    const c = await signedUp();
    await c.clock.advance(ROTATE + 1);
    c.transport.onRequest(isPutKeys, 'fail-after');
    await rejectsWith(run(c), 'network');
    await run(c);
    expect(await servedSignedId(c)).toBe(2);
    expect((await storedSigned(c)).map((k) => k.id)).toEqual([1, 2]);
  });
});
