import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { LIMITS } from '@orbit/protocol';
import { buildApp } from '../src/app';
import { sweepExpiredLinkRequests } from '../src/accounts';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { login, makeFixture, signUp, signedListWire, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const STEP_MS = 30_000;
const b = toBase64Url;

describe('link mailbox', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_15' };
    bob = { ...(await makeFixture()), username: 'Bob_15' };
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
    return { app, clock };
  }

  /** Alice's listed device 1, plus unlisted extra devices 2, 3, ... (each logged in a step later). */
  async function aliceWith(extra: number) {
    const { app, clock } = await make();
    const s1 = await signUp(app, clock, alice);
    const tokens: string[] = [];
    for (let i = 0; i < extra; i += 1) {
      clock.advance(STEP_MS);
      const l = await login(app, alice, s1.totpSecret, clock);
      expect(l.status).toBe(200);
      tokens.push(l.body.token);
    }
    return { app, clock, listed: s1.token, totpSecret: s1.totpSecret, tokens };
  }

  const reqBody = () => ({ publicKey: b(randomBytes(32)), mac: b(randomBytes(32)) });
  const rows = async () => (await db.pool.query('SELECT device_id, bundle FROM link_requests ORDER BY device_id')).rows;

  it('rejects every route without a valid token', async () => {
    const { app } = await make();
    const c = http(app);
    for (const res of [
      await c.post('/v1/link/requests', reqBody()),
      await c.get('/v1/link/requests'),
      await c.put('/v1/link/requests/2/bundle', { bundle: b(randomBytes(8)) }),
      await c.get('/v1/link/bundle'),
    ]) {
      expect(res.status).toBe(401);
    }
  });

  it('shows an unlisted device request to the listed device with the same key and mac', async () => {
    const { app, clock, listed, tokens } = await aliceWith(1);
    const body = reqBody();
    const post = await http(app).post('/v1/link/requests', body, tokens[0]);
    expect(post.status).toBe(204);
    const list = await http(app).get('/v1/link/requests', undefined, listed);
    expect(list.status).toBe(200);
    expect(list.body).toEqual({
      requests: [{ deviceId: 2, publicKey: body.publicKey, mac: body.mac, createdAt: clock.now() }],
    });
  });

  it('lists oldest first', async () => {
    const { app, clock, listed, tokens } = await aliceWith(2);
    const c = http(app);
    await c.post('/v1/link/requests', reqBody(), tokens[1]);
    clock.advance(1000);
    await c.post('/v1/link/requests', reqBody(), tokens[0]);
    const list = await c.get('/v1/link/requests', undefined, listed);
    expect(list.body.requests.map((r: { deviceId: number }) => r.deviceId)).toEqual([3, 2]);
  });

  it('answers 403 forbidden for the wrong side of the list', async () => {
    const { app, listed, tokens } = await aliceWith(1);
    const c = http(app);
    const post = await c.post('/v1/link/requests', reqBody(), listed);
    expect(post.status).toBe(403);
    expect(post.body).toEqual({ error: 'forbidden' });
    expect((await c.get('/v1/link/requests', undefined, tokens[0])).status).toBe(403);
    const put = await c.put('/v1/link/requests/2/bundle', { bundle: b(randomBytes(8)) }, tokens[0]);
    expect(put.status).toBe(403);
    expect(await rows()).toEqual([]);
  });

  it('replaces the same device request and clears an earlier bundle', async () => {
    const { app, listed, tokens } = await aliceWith(1);
    const c = http(app);
    await c.post('/v1/link/requests', reqBody(), tokens[0]);
    expect((await c.put('/v1/link/requests/2/bundle', { bundle: b(randomBytes(16)) }, listed)).status).toBe(204);
    const second = reqBody();
    expect((await c.post('/v1/link/requests', second, tokens[0])).status).toBe(204);
    const list = await c.get('/v1/link/requests', undefined, listed);
    expect(list.body.requests).toHaveLength(1);
    expect(list.body.requests[0].publicKey).toBe(second.publicKey);
    expect((await c.get('/v1/link/bundle', undefined, tokens[0])).status).toBe(404);
  });

  it('answers 404 for a bundle to a device with no request, or a malformed or huge id', async () => {
    const { app, listed } = await aliceWith(1);
    const c = http(app);
    const bundle = { bundle: b(randomBytes(8)) };
    for (const id of ['2', '1', '9', '4294967295']) {
      const res = await c.put(`/v1/link/requests/${id}/bundle`, bundle, listed);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'not_found' });
    }
    for (const id of ['x', '02', '-1', '4294967296']) {
      expect((await c.put(`/v1/link/requests/${id}/bundle`, bundle, listed)).status).toBe(400);
    }
  });

  it('accepts a 1 MiB bundle and answers 413 too_large for one byte more', async () => {
    const { app, listed, tokens } = await aliceWith(1);
    const c = http(app);
    await c.post('/v1/link/requests', reqBody(), tokens[0]);
    const max = new Uint8Array(LIMITS.maxLinkBundleBytes).fill(7);
    expect((await c.put('/v1/link/requests/2/bundle', { bundle: b(max) }, listed)).status).toBe(204);
    const over = new Uint8Array(LIMITS.maxLinkBundleBytes + 1).fill(7);
    const res = await c.put('/v1/link/requests/2/bundle', { bundle: b(over) }, listed);
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'too_large' });
    const got = await c.get('/v1/link/bundle', undefined, tokens[0]);
    expect(got.body.bundle).toBe(b(max));
  });

  it('serves the bundle to the requesting device, repeatedly', async () => {
    const { app, listed, tokens } = await aliceWith(1);
    const c = http(app);
    expect((await c.get('/v1/link/bundle', undefined, tokens[0])).status).toBe(404);
    await c.post('/v1/link/requests', reqBody(), tokens[0]);
    expect((await c.get('/v1/link/bundle', undefined, tokens[0])).status).toBe(404);
    const bundle = b(randomBytes(64));
    expect((await c.put('/v1/link/requests/2/bundle', { bundle }, listed)).status).toBe(204);
    for (let i = 0; i < 2; i += 1) {
      const got = await c.get('/v1/link/bundle', undefined, tokens[0]);
      expect(got.status).toBe(200);
      expect(got.body).toEqual({ bundle });
    }
  });

  it('expires after 600 000 ms and the sweep deletes the rows', async () => {
    const { app, clock, listed, tokens } = await aliceWith(1);
    const c = http(app);
    await c.post('/v1/link/requests', reqBody(), tokens[0]);
    await c.put('/v1/link/requests/2/bundle', { bundle: b(randomBytes(8)) }, listed);
    clock.advance(LIMITS.linkTtlMs);
    expect((await c.get('/v1/link/requests', undefined, listed)).body.requests).toHaveLength(0);
    expect((await c.get('/v1/link/bundle', undefined, tokens[0])).status).toBe(404);
    expect((await c.put('/v1/link/requests/2/bundle', { bundle: b(randomBytes(8)) }, listed)).status).toBe(404);
    expect(await rows()).toHaveLength(1);
    expect(await sweepExpiredLinkRequests(db.pool, clock.now())).toBe(1);
    expect(await rows()).toHaveLength(0);
  });

  it('is still live one millisecond before expiry', async () => {
    const { app, clock, listed, tokens } = await aliceWith(1);
    const c = http(app);
    await c.post('/v1/link/requests', reqBody(), tokens[0]);
    clock.advance(LIMITS.linkTtlMs - 1);
    expect((await c.get('/v1/link/requests', undefined, listed)).body.requests).toHaveLength(1);
  });

  it('allows five open requests and answers 429 to a sixth, but not to a replacement', async () => {
    const { app, listed, tokens } = await aliceWith(6);
    const c = http(app);
    for (const t of tokens.slice(0, 5)) expect((await c.post('/v1/link/requests', reqBody(), t)).status).toBe(204);
    const sixth = await c.post('/v1/link/requests', reqBody(), tokens[5]);
    expect(sixth.status).toBe(429);
    expect(sixth.body).toEqual({ error: 'rate_limited' });
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(0);
    expect((await c.post('/v1/link/requests', reqBody(), tokens[0])).status).toBe(204);
    expect((await c.get('/v1/link/requests', undefined, listed)).body.requests).toHaveLength(5);
  });

  it('answers 429 after linkPerAccountPerHour requests', async () => {
    const { app, clock } = await make();
    const s1 = await signUp(app, clock, alice);
    clock.advance(STEP_MS);
    const second = await login(app, alice, s1.totpSecret, clock);
    const c = http(app);
    for (let i = 0; i < 30; i += 1) {
      expect((await c.post('/v1/link/requests', reqBody(), second.body.token)).status).toBe(204);
    }
    const res = await c.post('/v1/link/requests', reqBody(), second.body.token);
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('a request of a device the list names is neither shown nor counted toward the cap', async () => {
    const { app, listed, tokens } = await aliceWith(6);
    const c = http(app);
    for (const t of tokens.slice(0, 5)) expect((await c.post('/v1/link/requests', reqBody(), t)).status).toBe(204);
    // The list now names device 2 (the first of the five): its request is spent.
    expect((await c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), listed)).status).toBe(200);
    const shown = (await c.get('/v1/link/requests', undefined, listed)).body.requests.map((r: { deviceId: number }) => r.deviceId);
    expect(shown).toEqual([3, 4, 5, 6]);
    // Four open requests count: a fifth (device 7) is accepted.
    expect((await c.post('/v1/link/requests', reqBody(), tokens[5])).status).toBe(204);
  });

  it('removes the request with its device', async () => {
    const { app, listed, tokens } = await aliceWith(1);
    const c = http(app);
    await c.post('/v1/link/requests', reqBody(), tokens[0]);
    expect(await rows()).toHaveLength(1);
    expect((await c.del('/v1/devices/2', undefined, listed)).status).toBe(204);
    expect(await rows()).toHaveLength(0);
  });

  it("never shows another account's requests", async () => {
    const { app, clock, tokens } = await aliceWith(1);
    const b1 = await signUp(app, clock, bob);
    const c = http(app);
    await c.post('/v1/link/requests', reqBody(), tokens[0]);
    expect((await c.get('/v1/link/requests', undefined, b1.token)).body).toEqual({ requests: [] });
    const put = await c.put('/v1/link/requests/2/bundle', { bundle: b(randomBytes(8)) }, b1.token);
    expect(put.status).toBe(404);
    expect((await c.get('/v1/link/bundle', undefined, b1.token)).status).toBe(404);
  });
});
