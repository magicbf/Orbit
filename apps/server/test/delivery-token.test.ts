import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, sha256, toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import { deliveryTokenMatches } from '../src/accounts';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { makeFixture, signUp, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const b = toBase64Url;
const HOUR_MS = 3_600_000;

describe('PUT /v1/account/delivery-token', () => {
  let db: TestDatabase;
  let alice: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_dt' };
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

  async function make() {
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    apps.push(app);
    const s = await signUp(app, clock, alice);
    return { app, clock, token: s.token };
  }

  const stored = async (): Promise<Buffer | null> =>
    (await db.pool.query('SELECT delivery_token_hash FROM accounts')).rows[0].delivery_token_hash;

  it('stores the SHA-256 of the token, never the token, and a second PUT replaces it', async () => {
    const { app, token } = await make();
    expect(await stored()).toBeNull();
    const t1 = randomBytes(16);
    const res = await http(app).put('/v1/account/delivery-token', { token: b(t1) }, token);
    expect(res.status).toBe(204);
    const h1 = await stored();
    expect(h1).toEqual(Buffer.from(sha256(t1)));
    expect(h1).not.toEqual(Buffer.from(t1));
    const t2 = randomBytes(16);
    expect((await http(app).put('/v1/account/delivery-token', { token: b(t2) }, token)).status).toBe(204);
    expect(await stored()).toEqual(Buffer.from(sha256(t2)));
  });

  it('answers 429 for the eleventh PUT in an hour and recovers after it', async () => {
    const { app, clock, token } = await make();
    const c = http(app);
    for (let i = 0; i < 10; i += 1) {
      expect((await c.put('/v1/account/delivery-token', { token: b(randomBytes(16)) }, token)).status).toBe(204);
    }
    const limited = await c.put('/v1/account/delivery-token', { token: b(randomBytes(16)) }, token);
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: 'rate_limited' });
    clock.advance(HOUR_MS + 1000);
    expect((await c.put('/v1/account/delivery-token', { token: b(randomBytes(16)) }, token)).status).toBe(204);
  });

  it('rejects malformed bodies with 400 and stores nothing', async () => {
    const { app, token } = await make();
    const c = http(app);
    for (const body of [
      {},
      { token: b(randomBytes(15)) },
      { token: b(randomBytes(17)) },
      { token: 'not base64url!!!!!!!!!!!!' },
      { token: b(randomBytes(16)), extra: 1 },
      { token: 5 },
    ]) {
      expect((await c.put('/v1/account/delivery-token', body, token)).status).toBe(400);
    }
    expect(await stored()).toBeNull();
  });

  it('is 401 unauthorized without a Bearer token', async () => {
    const { app } = await make();
    const res = await http(app).put('/v1/account/delivery-token', { token: b(randomBytes(16)) });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'invalid_credentials' });
    expect(await stored()).toBeNull();
  });
});

describe('deliveryTokenMatches', () => {
  it('is false for null, wrong-length, and right-length wrong-value tokens, true for the right one', () => {
    const token = randomBytes(16);
    const hash = Buffer.from(sha256(token));
    expect(deliveryTokenMatches(null, token)).toBe(false);
    expect(deliveryTokenMatches(hash, token)).toBe(true);
    expect(deliveryTokenMatches(hash, randomBytes(16))).toBe(false);
    expect(deliveryTokenMatches(hash, randomBytes(15))).toBe(false);
    expect(deliveryTokenMatches(Buffer.alloc(0), token)).toBe(false);
  });
});
