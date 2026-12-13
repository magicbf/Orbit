import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { toBase64Url } from '@orbit/crypto';
import type { BundleResponse, IdentityResponse } from '@orbit/protocol';
import { buildApp } from '../src/app';
import type { Config } from '../src/config';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { makeFixture, signedListWire, signUp, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const HOUR_MS = 3_600_000;
const b = toBase64Url;

const config = (over: Partial<Config['limits']> = {}): Config => {
  const base = testConfig();
  return { ...base, limits: { ...base.limits, signupPerHour: 1_000_000, ...over } };
};

describe('GET /v1/identity/:username', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    const base = await makeFixture();
    alice = { ...base, username: 'Alice_41' };
    bob = { ...base, username: 'Bob_41' };
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function pair(cfg: Config = config()) {
    const clock = new FakeClock();
    const app = await buildApp({
      config: cfg,
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    apps.push(app);
    const a = await signUp(app, clock, alice);
    const bo = await signUp(app, clock, bob);
    return { app, clock, c: http(app), ta: a.token, tb: bo.token };
  }

  const otpCount = async (): Promise<number> =>
    (
      await db.pool.query(
        `SELECT count(*)::int AS n FROM one_time_prekeys p JOIN accounts a ON a.id = p.account_id WHERE a.username = 'bob_41'`,
      )
    ).rows[0].n;

  it('returns the key and signed list the bundle route returns, and consumes no prekey', async () => {
    const { c, ta } = await pair();
    const before = await otpCount();
    const res = await c.get('/v1/identity/Bob_41', undefined, ta);
    expect(res.status).toBe(200);
    const id: IdentityResponse = res.body;
    expect(id).toEqual({ identityKey: b(bob.identity.signing.publicKey), deviceList: signedListWire(bob, 1, [1]) });
    expect(await otpCount()).toBe(before);
    for (let i = 0; i < 5; i++) expect((await c.get('/v1/identity/bob_41', undefined, ta)).status).toBe(200);
    expect(await otpCount()).toBe(before);

    const bundle: BundleResponse = (await c.get('/v1/bundles/bob_41', undefined, ta)).body;
    expect({ identityKey: bundle.identityKey, deviceList: bundle.deviceList }).toEqual(id);
  });

  it('answers an unknown or invalid name with 404', async () => {
    const { c, ta } = await pair();
    expect((await c.get('/v1/identity/nobody_41', undefined, ta)).status).toBe(404);
    expect((await c.get('/v1/identity/b%00d', undefined, ta)).status).toBe(404);
  });

  it('is 401 without a token', async () => {
    const { c } = await pair();
    expect((await c.get('/v1/identity/bob_41')).status).toBe(401);
  });

  it('charges the bundle account limit: 60 lookups an hour, shared with bundle fetches', async () => {
    const { c, clock, ta } = await pair();
    for (let i = 0; i < 59; i++) expect((await c.get('/v1/identity/bob_41', undefined, ta)).status).toBe(200);
    expect((await c.get('/v1/bundles/bob_41', undefined, ta)).status).toBe(200);
    const res = await c.get('/v1/identity/bob_41', undefined, ta);
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'rate_limited' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    clock.advance(HOUR_MS + 1);
    expect((await c.get('/v1/identity/bob_41', undefined, ta)).status).toBe(200);
  });

  it('charges the distinct-target limit shared with the bundle route', async () => {
    const { c, ta } = await pair();
    for (let i = 0; i < 30; i++) expect((await c.get(`/v1/identity/name_${i}`, undefined, ta)).status).toBe(404);
    expect((await c.get('/v1/identity/name_3', undefined, ta)).status).toBe(404);
    expect((await c.get('/v1/identity/name_30', undefined, ta)).status).toBe(429);
    expect((await c.get('/v1/bundles/bob_41', undefined, ta)).status).toBe(429);
  });

  it('charges the per-IP bundle limit', async () => {
    const { c, ta, tb } = await pair(config({ bundlesPerIpPerHour: 3 }));
    expect((await c.get('/v1/identity/bob_41', undefined, ta)).status).toBe(200);
    expect((await c.get('/v1/identity/alice_41', undefined, tb)).status).toBe(200);
    expect((await c.get('/v1/bundles/bob_41', undefined, ta)).status).toBe(200);
    expect((await c.get('/v1/identity/alice_41', undefined, tb)).status).toBe(429);
  });
});
