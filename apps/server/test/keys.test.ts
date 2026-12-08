import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { login, makeFixture, oneTimePreKeysWire, signedPreKeyWire, signUp, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const quiet = (): Writable => new Writable({ write: (_c, _e, cb) => cb() });
const STEP_MS = 30_000;
const U32_MAX = 4_294_967_295;

describe('prekey upload and count', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let mallory: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_12' };
    mallory = await makeFixture();
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  /** Alice with device 1 (20 one-time prekeys from sign-up) and device 2 (none). */
  async function setup() {
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: quiet(),
    });
    apps.push(app);
    const s1 = await signUp(app, clock, alice);
    clock.advance(STEP_MS);
    const second = await login(app, alice, s1.totpSecret, clock);
    expect(second.status).toBe(200);
    return { app, t1: s1.token, t2: second.body.token as string, c: http(app) };
  }

  const stored = async (device: number) =>
    (
      await db.pool.query(
        `SELECT count(*)::int AS n FROM one_time_prekeys p JOIN accounts a ON a.id = p.account_id
          WHERE a.username = 'alice_12' AND p.device_id = $1`,
        [device],
      )
    ).rows[0].n as number;

  const signedPreKeyRow = async (device: number) =>
    (
      await db.pool.query(
        `SELECT d.signed_prekey_id, d.signed_prekey, d.signed_prekey_signature FROM devices d
           JOIN accounts a ON a.id = d.account_id WHERE a.username = 'alice_12' AND d.id = $1`,
        [device],
      )
    ).rows[0];

  it('requires a valid token', async () => {
    const { c } = await setup();
    for (const res of [
      await c.get('/v1/keys/count'),
      await c.put('/v1/keys', {}),
      await c.get('/v1/keys/count', undefined, 'A'.repeat(43)),
      await c.put('/v1/keys', {}, 'A'.repeat(43)),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'invalid_credentials' });
    }
  });

  it('counts the calling device only: device 2 uploads and counts apart from device 1', async () => {
    const { c, t1, t2 } = await setup();
    expect((await c.get('/v1/keys/count', undefined, t1)).body).toEqual({ oneTimePreKeys: 20 });
    expect((await c.get('/v1/keys/count', undefined, t2)).body).toEqual({ oneTimePreKeys: 0 });
    const up = await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(1, 7) }, t2);
    expect(up.status).toBe(200);
    expect(up.body).toEqual({ oneTimePreKeys: 7 });
    expect((await c.get('/v1/keys/count', undefined, t2)).body).toEqual({ oneTimePreKeys: 7 });
    expect((await c.get('/v1/keys/count', undefined, t1)).body).toEqual({ oneTimePreKeys: 20 });
    expect(await stored(1)).toBe(20);
    expect(await stored(2)).toBe(7);
  });

  it('stores up to 200 one-time prekeys per device and refuses the next with 400', async () => {
    const { c, t2 } = await setup();
    expect((await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(1, 100) }, t2)).body).toEqual({
      oneTimePreKeys: 100,
    });
    expect((await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(101, 100) }, t2)).body).toEqual({
      oneTimePreKeys: 200,
    });
    const over = await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(201, 1) }, t2);
    expect(over.status).toBe(400);
    expect(over.body).toEqual({ error: 'invalid_request' });
    expect((await c.get('/v1/keys/count', undefined, t2)).body).toEqual({ oneTimePreKeys: 200 });
    expect(await stored(2)).toBe(200);
  });

  it('refuses 101 in one request with 400 and stores nothing', async () => {
    const { c, t2 } = await setup();
    const res = await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(1, 101) }, t2);
    expect(res.status).toBe(400);
    expect(await stored(2)).toBe(0);
  });

  it('refuses a batch that would cross 200 as a whole, storing none of it', async () => {
    const { c, t1 } = await setup();
    // 20 stored from sign-up; 100 + 80 reach 200, a batch of 1 more does not fit.
    expect((await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(100, 100) }, t1)).status).toBe(200);
    expect((await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(300, 81) }, t1)).status).toBe(400);
    expect(await stored(1)).toBe(120);
    expect((await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(300, 80) }, t1)).body).toEqual({
      oneTimePreKeys: 200,
    });
  });

  it('answers 409 duplicate_prekey for a stored id and stores nothing from that request', async () => {
    const { c, t1 } = await setup();
    const before = await signedPreKeyRow(1);
    const fresh = oneTimePreKeysWire(1000, 3);
    const clash = oneTimePreKeysWire(5, 1); // ids 1..20 are stored from sign-up
    const res = await c.put(
      '/v1/keys',
      { signedPreKey: signedPreKeyWire(alice, 77), oneTimePreKeys: [...fresh, ...clash] },
      t1,
    );
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'duplicate_prekey' });
    expect(await stored(1)).toBe(20);
    // The signed prekey replacement of the failing request was not applied either.
    expect(await signedPreKeyRow(1)).toEqual(before);
    // The fresh ids are still free.
    expect((await c.put('/v1/keys', { oneTimePreKeys: fresh }, t1)).body).toEqual({ oneTimePreKeys: 23 });
  });

  it('answers 400 for a duplicate id inside one request', async () => {
    const { c, t2 } = await setup();
    const one = oneTimePreKeysWire(1, 2);
    const res = await c.put('/v1/keys', { oneTimePreKeys: [one[0], { ...one[1], id: 1 }] }, t2);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_request' });
    expect(await stored(2)).toBe(0);
  });

  it('answers 400 for ids 0 and 2^32 and accepts 1 and 2^32-1', async () => {
    const { c, t2 } = await setup();
    const [k] = oneTimePreKeysWire(1, 1);
    for (const id of [0, U32_MAX + 1, -1, 1.5]) {
      const res = await c.put('/v1/keys', { oneTimePreKeys: [{ ...k, id }] }, t2);
      expect(res.status, String(id)).toBe(400);
    }
    expect(await stored(2)).toBe(0);
    const ok = await c.put('/v1/keys', { oneTimePreKeys: [{ ...k, id: 1 }, { ...k, id: U32_MAX }] }, t2);
    expect(ok.body).toEqual({ oneTimePreKeys: 2 });
  });

  it('answers 400 for a key of the wrong length or encoding', async () => {
    const { c, t2 } = await setup();
    const [k] = oneTimePreKeysWire(1, 1);
    const short = toBase64Url(new Uint8Array(31).fill(3));
    const long = toBase64Url(new Uint8Array(33).fill(3));
    for (const publicKey of [short, long, '', `${(k as { publicKey: string }).publicKey}=`, '!'.repeat(43)]) {
      const res = await c.put('/v1/keys', { oneTimePreKeys: [{ id: 1, publicKey }] }, t2);
      expect(res.status, publicKey).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
    }
    const spk = signedPreKeyWire(alice, 2);
    for (const bad of [{ ...spk, publicKey: short }, { ...spk, signature: short }, { ...spk, id: -1 }, { ...spk, id: U32_MAX + 1 }]) {
      expect((await c.put('/v1/keys', { signedPreKey: bad }, t2)).status).toBe(400);
    }
    expect(await stored(2)).toBe(0);
  });

  it('answers 400 for non-object and unknown-field bodies, never 500', async () => {
    const { c, t2 } = await setup();
    for (const body of [[], 'x', 5, null, { extra: 1 }, { oneTimePreKeys: 'x' }, { oneTimePreKeys: [1] }, { signedPreKey: {} }]) {
      const res = await c.put('/v1/keys', body, t2);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('replaces the signed prekey when its signature checks out', async () => {
    const { c, t1, t2 } = await setup();
    const old = await signedPreKeyRow(1);
    const next = signedPreKeyWire(alice, 9);
    const res = await c.put('/v1/keys', { signedPreKey: next }, t1);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ oneTimePreKeys: 20 });
    const row = await signedPreKeyRow(1);
    expect(row.signed_prekey_id).toBe(9);
    expect(toBase64Url(row.signed_prekey)).toBe(next.publicKey);
    expect(toBase64Url(row.signed_prekey_signature)).toBe(next.signature);
    expect(row.signed_prekey_id).not.toBe(old.signed_prekey_id);
    // Only the calling device's prekey changed.
    expect((await signedPreKeyRow(2)).signed_prekey_id).toBeNull();
    // An empty body is a no-op that still reports the count.
    expect((await c.put('/v1/keys', {}, t2)).body).toEqual({ oneTimePreKeys: 0 });
  });

  it('rejects a signed prekey from another identity, or with a swapped id, with 422 bad_signature', async () => {
    const { c, t1 } = await setup();
    const before = await signedPreKeyRow(1);
    const byOther = signedPreKeyWire(mallory, 9);
    const swappedId = { ...signedPreKeyWire(alice, 9), id: 10 };
    for (const spk of [byOther, swappedId]) {
      const res = await c.put('/v1/keys', { signedPreKey: spk, oneTimePreKeys: oneTimePreKeysWire(500, 2) }, t1);
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'bad_signature' });
    }
    expect(await signedPreKeyRow(1)).toEqual(before);
    expect(await stored(1)).toBe(20);
  });

  it('never lets parallel uploads exceed 200 stored prekeys', async () => {
    const { c, t2 } = await setup();
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(1 + i * 100, 100) }, t2)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 400, 400, 400]);
    expect(await stored(2)).toBe(200);
    expect((await c.get('/v1/keys/count', undefined, t2)).body).toEqual({ oneTimePreKeys: 200 });
  });

  it('answers 409 for exactly one of two parallel uploads of the same ids', async () => {
    const { c, t2 } = await setup();
    const keys = oneTimePreKeysWire(1, 10);
    const results = await Promise.all([
      c.put('/v1/keys', { oneTimePreKeys: keys }, t2),
      c.put('/v1/keys', { oneTimePreKeys: keys }, t2),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stored(2)).toBe(10);
  });
});
