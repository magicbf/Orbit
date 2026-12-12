import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { WS_CLOSE } from '@orbit/protocol';
import { buildApp } from '../src/app';
import { sweepUnlistedDevices } from '../src/accounts';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { login, makeFixture, signedListWire, signUp, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';
import { closeAllSockets, openSocket } from './helpers/ws';

const STEP_MS = 30_000;
const TTL = 3_600_000;
const b = toBase64Url;

describe('sweepUnlistedDevices', () => {
  let db: TestDatabase;
  let alice: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_16' };
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
  });
  afterEach(async () => {
    await closeAllSockets();
    vi.restoreAllMocks();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  /** Alice's listed device 1 and an unlisted device 2 (created at the clock's current time). */
  async function setup() {
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    apps.push(app);
    const s1 = await signUp(app, clock, alice);
    clock.advance(STEP_MS);
    const l = await login(app, alice, s1.totpSecret, clock);
    expect(l.status).toBe(200);
    const created = (await db.pool.query('SELECT created_at FROM devices WHERE id = 2')).rows[0].created_at;
    const accountId: string = (await db.pool.query('SELECT id FROM accounts')).rows[0].id;
    return { app, clock, totpSecret: s1.totpSecret, c: http(app), t1: s1.token, t2: l.body.token as string, created: Number(created), accountId };
  }
  const ids = async () => (await db.pool.query('SELECT id FROM devices ORDER BY id')).rows.map((r) => r.id);

  it('deletes an unlisted device at the TTL and keeps it one millisecond before', async () => {
    const e = await setup();
    expect(await sweepUnlistedDevices(db.pool, e.created + TTL - 1, TTL)).toEqual([]);
    expect(await ids()).toEqual([1, 2]);
    expect(await sweepUnlistedDevices(db.pool, e.created + TTL, TTL)).toEqual([
      { accountId: e.accountId, deviceId: 2 },
    ]);
    expect(await ids()).toEqual([1]);
  });

  it('deletes several unlisted devices of one account and of another in one sweep, and returns them all', async () => {
    const e = await setup();
    e.clock.advance(STEP_MS);
    expect((await login(e.app, alice, e.totpSecret, e.clock)).status).toBe(200);
    const bob: Fixture = { ...(await makeFixture()), username: 'Bob_16' };
    const sb = await signUp(e.app, e.clock, bob);
    e.clock.advance(STEP_MS);
    expect((await login(e.app, bob, sb.totpSecret, e.clock)).status).toBe(200);
    const bobId: string = (await db.pool.query('SELECT id FROM accounts WHERE username = $1', ['bob_16'])).rows[0].id;
    const removed = await sweepUnlistedDevices(db.pool, e.clock.now() + TTL, TTL);
    const key = (r: { accountId: string; deviceId: number }) => `${r.accountId}:${r.deviceId}`;
    expect(removed.map(key).sort()).toEqual([`${e.accountId}:2`, `${e.accountId}:3`, `${bobId}:2`].sort());
    expect(await ids()).toEqual([1, 1]);
  });

  it('keeps a listed device however old it is', async () => {
    const e = await setup();
    expect((await e.c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), e.t1)).status).toBe(200);
    expect(await sweepUnlistedDevices(db.pool, e.created + 10 * TTL, TTL)).toEqual([]);
    expect(await ids()).toEqual([1, 2]);
  });

  it('deletes a device dropped from the list (its row remains) once it is older than the TTL', async () => {
    const e = await setup();
    expect((await e.c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), e.t1)).status).toBe(200);
    expect((await e.c.put('/v1/device-list', signedListWire(alice, 3, [1]), e.t1)).status).toBe(200);
    expect(await ids()).toEqual([1, 2]);
    expect(await sweepUnlistedDevices(db.pool, e.created + TTL, TTL)).toEqual([
      { accountId: e.accountId, deviceId: 2 },
    ]);
    expect(await ids()).toEqual([1]);
  });

  it('the app sweep closes the socket with the revocation code, ends the token and drops the link request', async () => {
    const intervals: (() => void)[] = [];
    const real = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      intervals.push(fn);
      return real(fn, ms);
    }) as typeof setInterval);
    const e = await setup();
    vi.restoreAllMocks();

    expect(
      (await e.c.post('/v1/link/requests', { publicKey: b(randomBytes(32)), mac: b(randomBytes(32)) }, e.t2)).status,
    ).toBe(204);
    const s = await openSocket(e.app, { token: e.t2 });
    await s.waitFor((x) => x.frames.some((f) => f.type === 'ready'));

    e.clock.advance(e.created + TTL - e.clock.now());
    for (const fn of intervals) fn();
    expect(await s.waitForClose()).toEqual({ code: WS_CLOSE.revoked, reason: 'revoked' });
    expect(await ids()).toEqual([1]);
    expect((await e.c.get('/v1/devices', undefined, e.t2)).status).toBe(401);
    expect((await db.pool.query('SELECT 1 FROM link_requests')).rows).toEqual([]);
    expect((await e.c.get('/v1/devices', undefined, e.t1)).status).toBe(200);
  });
});
