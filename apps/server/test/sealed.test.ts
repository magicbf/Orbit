import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { DELIVERY_TOKEN_HEADER, type BundleResponse } from '@orbit/protocol';
import { buildApp } from '../src/app';
import type { Config } from '../src/config';
import { createInlineHasher } from '../src/hasher';
import { fetchEnvelopes, sweepExpiredEnvelopes } from '../src/queue';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { makeFixture, signUp, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';
import { closeAllSockets, openSocket } from './helpers/ws';

const b = toBase64Url;
const BAD = { error: 'bad_delivery_token' };

const config = (limits: Partial<Config['limits']> = {}): Config => {
  const base = testConfig();
  return { ...base, limits: { ...base.limits, signupPerHour: 1_000_000, ...limits } };
};

describe('sealed routes', () => {
  let db: TestDatabase;
  let bob: Fixture;
  let alice: Fixture;
  const apps: FastifyInstance[] = [];
  let logs: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    const base = await makeFixture();
    bob = { ...base, username: 'Bob_sealed' };
    alice = { ...base, username: 'Alice_sealed' };
  });
  beforeEach(async () => {
    logs = [];
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await closeAllSockets();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  /** Bob signed up with a registered delivery token; Alice signed up with none. */
  async function setup(cfg: Config = config()) {
    const clock = new FakeClock();
    const app = await buildApp({
      config: cfg,
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({
        write: (chunk, _e, cb) => {
          logs.push(String(chunk));
          cb();
        },
      }),
    });
    apps.push(app);
    const c = http(app);
    const bo = await signUp(app, clock, bob);
    const al = await signUp(app, clock, alice);
    const token = randomBytes(16);
    expect((await c.put('/v1/account/delivery-token', { token: b(token) }, bo.token)).status).toBe(204);
    return { app, c, clock, tb: bo.token, ta: al.token, token };
  }

  const sealed = (
    app: FastifyInstance,
    method: 'GET' | 'POST',
    name: string,
    token: string | undefined,
    opts: { payload?: unknown; headers?: Record<string, string>; ip?: string } = {},
  ) =>
    app
      .inject({
        method,
        url: `/v1/sealed/${method === 'GET' ? 'bundles' : 'messages'}/${name}`,
        headers: { ...(token === undefined ? {} : { [DELIVERY_TOKEN_HEADER]: token }), ...opts.headers },
        ...(opts.payload === undefined ? {} : { payload: opts.payload as object }),
        ...(opts.ip === undefined ? {} : { remoteAddress: opts.ip }),
      })
      .then((r) => ({ status: r.statusCode, body: r.body.length > 0 ? JSON.parse(r.body) : undefined }));

  const send = (version: number, envelope = randomBytes(100)) => ({
    deviceListVersion: version,
    messages: [{ deviceId: 1, envelope: b(envelope) }],
  });
  const count = async (): Promise<number> => (await db.pool.query('SELECT count(*)::int AS n FROM envelopes')).rows[0].n;

  it('delivers a sealed send to the recipient socket and stores no sender', async () => {
    const { app, tb, token } = await setup();
    const sock = await openSocket(app, { token: tb });
    await sock.opened;
    const env = randomBytes(100);
    const res = await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(1, env) });
    expect(res.status).toBe(204);
    await sock.waitFor((s) => s.envelopes().length === 1);
    expect(sock.envelopes()[0]!.envelope).toBe(b(env));
    // The table is exactly what migration 0002 created: nothing in it can name a sender.
    const cols = await db.pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'envelopes' ORDER BY column_name`,
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual(['account_id', 'body', 'device_id', 'ephemeral', 'expires_at', 'id']);
  });

  it('answers a sealed bundle in the authenticated shape and consumes one one-time prekey', async () => {
    const { app, c, tb, ta, token } = await setup();
    expect((await c.get('/v1/keys/count', undefined, tb)).body).toEqual({ oneTimePreKeys: 20 });
    const res = await sealed(app, 'GET', 'bob_sealed', b(token));
    expect(res.status).toBe(200);
    const bundle: BundleResponse = res.body;
    const authed: BundleResponse = (await c.get('/v1/bundles/bob_sealed', undefined, ta)).body;
    expect(Object.keys(bundle).sort()).toEqual(Object.keys(authed).sort());
    expect(bundle.identityKey).toBe(authed.identityKey);
    expect(bundle.deviceList).toEqual(authed.deviceList);
    expect(bundle.devices.map((d) => d.deviceId)).toEqual([1]);
    expect(bundle.devices[0]!.oneTimePreKey).toBeDefined();
    // One for the sealed fetch, one for the authenticated fetch.
    expect((await c.get('/v1/keys/count', undefined, tb)).body).toEqual({ oneTimePreKeys: 18 });
  });

  it('answers every kind of bad token with the same 401 body, and stores or takes nothing', async () => {
    const { app, token } = await setup();
    const cases: [string, string | undefined][] = [
      ['bob_sealed', b(randomBytes(16))], // wrong
      ['bob_sealed', undefined], // missing
      ['bob_sealed', b(randomBytes(15))], // too short
      ['bob_sealed', '!!!'], // malformed
      ['nobody_here', b(token)], // unknown name
      ['x', b(token)], // invalid name
      ['alice_sealed', b(token)], // account without a token
    ];
    for (const [name, tok] of cases) {
      for (const method of ['POST', 'GET'] as const) {
        const res = await sealed(app, method, name, tok, method === 'POST' ? { payload: send(1) } : {});
        expect(res.status).toBe(401);
        expect(res.body).toEqual(BAD);
      }
    }
    expect(await count()).toBe(0);
  });

  it('refuses a request with an Authorization header, even with a valid token', async () => {
    const { app, tb, token } = await setup();
    const headers = { authorization: `Bearer ${tb}` };
    const post = await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(1), headers });
    expect(post).toEqual({ status: 400, body: { error: 'invalid_request' } });
    expect((await sealed(app, 'GET', 'bob_sealed', b(token), { headers })).status).toBe(400);
    expect(await count()).toBe(0);
  });

  it('stops honouring the old token once a new one is registered', async () => {
    const { app, c, tb, token } = await setup();
    expect((await sealed(app, 'GET', 'bob_sealed', b(token))).status).toBe(200);
    const next = randomBytes(16);
    expect((await c.put('/v1/account/delivery-token', { token: b(next) }, tb)).status).toBe(204);
    expect(await sealed(app, 'GET', 'bob_sealed', b(token))).toEqual({ status: 401, body: BAD });
    expect((await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(1) })).status).toBe(401);
    expect((await sealed(app, 'POST', 'bob_sealed', b(next), { payload: send(1) })).status).toBe(204);
  });

  it('answers 409 stale_device_list for a wrong deviceListVersion', async () => {
    const { app, token } = await setup();
    const res = await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(7) });
    expect(res).toEqual({ status: 409, body: { error: 'stale_device_list' } });
    expect(await count()).toBe(0);
  });

  it('charges a wrong token 10 units of the per-IP send limit: the 61st wrong request is 429', async () => {
    const { app } = await setup();
    for (let i = 0; i < 60; i += 1) {
      const res = await sealed(app, 'POST', 'bob_sealed', b(randomBytes(16)), { payload: send(1), ip: '10.1.2.3' });
      expect(res.status).toBe(401);
    }
    const res = await sealed(app, 'POST', 'bob_sealed', b(randomBytes(16)), { payload: send(1), ip: '10.1.2.3' });
    expect(res.status).toBe(429);
    // Another address prefix is unaffected.
    expect((await sealed(app, 'POST', 'bob_sealed', b(randomBytes(16)), { payload: send(1), ip: '10.9.9.9' })).status).toBe(401);
  });

  it('limits sealed bundles per IP separately from sends', async () => {
    const { app, token } = await setup(config({ sealedBundlesPerIpPerHour: 3 }));
    for (let i = 0; i < 3; i += 1) expect((await sealed(app, 'GET', 'bob_sealed', b(token))).status).toBe(200);
    expect((await sealed(app, 'GET', 'bob_sealed', b(token))).status).toBe(429);
    expect((await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(1) })).status).toBe(204);
  });

  it('delivers an ephemeral sealed send to a connected socket', async () => {
    const { app, tb, token } = await setup();
    const sock = await openSocket(app, { token: tb });
    await sock.opened;
    const env = randomBytes(100);
    expect((await sealed(app, 'POST', 'bob_sealed', b(token), { payload: { ...send(1, env), ephemeral: true } })).status).toBe(204);
    await sock.waitFor((s) => s.envelopes().length === 1);
    expect(sock.envelopes()[0]!.envelope).toBe(b(env));
  });

  it('keeps an ephemeral sealed send for 10 s only, then the sweeper removes it', async () => {
    const { app, clock, token } = await setup();
    const at = clock.now();
    expect((await sealed(app, 'POST', 'bob_sealed', b(token), { payload: { ...send(1), ephemeral: true } })).status).toBe(204);
    const row = (await db.pool.query('SELECT account_id, expires_at FROM envelopes')).rows[0];
    expect(row.expires_at).toBe(at + 10_000);
    clock.advance(10_001);
    expect(await fetchEnvelopes(db.pool, row.account_id, 1, 0, 10, clock.now())).toEqual([]);
    expect(await sweepExpiredEnvelopes(db.pool, clock.now())).toBe(1);
    expect(await count()).toBe(0);
  });

  it.each([false, 'yes'])('rejects a sealed ephemeral %j as invalid_request', async (ephemeral) => {
    const { app, token } = await setup();
    const res = await sealed(app, 'POST', 'bob_sealed', b(token), { payload: { ...send(1), ephemeral } });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_request' });
    expect(await count()).toBe(0);
  });

  it('limits sealed sends per recipient', async () => {
    const { app, token } = await setup(config({ sealedSendsPerRecipientPerHour: 3 }));
    for (let i = 0; i < 3; i += 1) {
      expect((await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(1), ip: `10.0.${i}.1` })).status).toBe(204);
    }
    const res = await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(1), ip: '10.0.9.1' });
    expect(res.status).toBe(429);
    expect(await count()).toBe(3);
  });

  it('logs neither the token nor the username', async () => {
    const { app, token } = await setup();
    await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(1) });
    await sealed(app, 'GET', 'bob_sealed', b(token));
    await sealed(app, 'GET', 'bob_sealed', b(randomBytes(16)));
    await sealed(app, 'POST', 'bob_sealed', b(token), { payload: send(9) });
    const all = logs.join('');
    expect(all).toContain('request');
    expect(all).not.toContain(b(token));
    expect(all.toLowerCase()).not.toContain('bob_sealed');
  });
});
