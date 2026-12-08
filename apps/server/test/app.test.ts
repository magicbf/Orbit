import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, sha256, toBase64Url } from '@orbit/crypto';
import { buildApp, requireDevice } from '../src/app';
import { ApiError } from '../src/errors';
import { BusyError, HasherUnavailableError, createInlineHasher, createPoolHasher } from '../src/hasher';
import { b64in } from '../src/wire';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

function logSink(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

describe('app core', () => {
  let db: TestDatabase;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function make(opts: { corsOrigins?: string[] } = {}) {
    const log = logSink();
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(opts.corsOrigins ? { corsOrigins: opts.corsOrigins } : {}),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: log.stream,
    });
    apps.push(app);
    return { app, log, clock };
  }

  it('answers GET /v1/health', async () => {
    const { app } = await make();
    const res = await http(app).get('/v1/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('exposes the context built from the deps', async () => {
    const { app, clock } = await make();
    expect(app.ctx.pool).toBe(db.pool);
    expect(app.ctx.now()).toBe(clock.now());
    clock.advance(5);
    expect(app.ctx.now()).toBe(1_800_000_000_005);
    expect(app.ctx.keys.pow.length).toBe(32);
  });

  it('returns 404 invalid_request for an unknown route', async () => {
    const { app } = await make();
    const res = await http(app).get('/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'invalid_request' });
  });

  it('maps ApiError to its status and sets Retry-After', async () => {
    const { app } = await make();
    app.get('/t/limited', async () => {
      throw new ApiError('rate_limited', 7);
    });
    app.get('/t/conflict', async () => {
      throw new ApiError('version_conflict');
    });
    const res = await http(app).get('/t/limited');
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'rate_limited' });
    expect(res.headers['retry-after']).toBe('7');
    const res2 = await http(app).get('/t/conflict');
    expect(res2.status).toBe(409);
    expect(res2.body).toEqual({ error: 'version_conflict' });
    expect(res2.headers['retry-after']).toBeUndefined();
  });

  it('turns any other error into 500 internal without logging its message', async () => {
    const { app, log } = await make();
    app.get('/t/throws', async () => {
      throw new Error('boom with secret-token');
    });
    const res = await http(app).get('/t/throws');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal' });
    const out = log.text();
    expect(out).toContain('"status":500');
    expect(out).not.toContain('boom');
    expect(out).not.toContain('secret-token');
  });

  it('maps a busy hasher to 503 busy without logging any input', async () => {
    const { app, log } = await make();
    const hasher = createPoolHasher({ workers: 1, queueMax: 0 });
    try {
      app.post('/t/hash', async () => {
        await hasher.hash(new Uint8Array(32), new Uint8Array(16), 1, 8 * 1024 * 1024);
        return { ok: true };
      });
      const c = http(app);
      const opts = { ip: '198.51.100.9' };
      const body = { username: 'zed_user' };
      const results = await Promise.all([
        c.post('/t/hash?q=secret', body, 'abc', opts),
        c.post('/t/hash?q=secret', body, 'abc', opts),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 503]);
      const busy = results.find((r) => r.status === 503);
      expect(busy?.body).toEqual({ error: 'busy' });
      const out = log.text();
      expect(out).toContain('"status":503');
      for (const banned of ['198.51.100.9', 'abc', 'zed_user', 'secret']) {
        expect(out).not.toContain(banned);
      }
    } finally {
      await hasher.close();
    }
  });

  it('answers 503 busy, not 500, when the hashing worker dies mid-job', async () => {
    const { app, log } = await make();
    const hasher = createPoolHasher({ workers: 1, queueMax: 1 });
    try {
      app.post('/t/hash', async () => {
        const job = hasher.hash(new Uint8Array(32), new Uint8Array(16), 3, 64 * 1024 * 1024);
        hasher.killWorkersForTest();
        await job;
        return { ok: true };
      });
      const res = await http(app).post('/t/hash', {});
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'busy' });
      expect(log.text()).not.toContain('internal error');
      expect(log.text()).not.toContain('exited');
    } finally {
      await hasher.close();
    }
  });

  it.each([
    ['BusyError', () => new BusyError()],
    ['HasherUnavailableError', () => new HasherUnavailableError()],
  ])('maps %s to 503 busy', async (_name, make503) => {
    const { app } = await make();
    app.get('/t/hasher', async () => {
      throw make503();
    });
    const res = await app.inject({ method: 'GET', url: '/t/hasher' });
    expect(res.statusCode).toBe(503);
    expect(res.body).toBe('{"error":"busy"}');
  });

  it.each([
    ['GET', '/v1/%zz'],
    ['DELETE', '/v1/devices/secret%zz'],
    ['GET', '/v1/devices/secret%'],
  ] as const)('answers a malformed URL %s %s with 400 invalid_request and echoes nothing', async (method, url) => {
    const { app, log } = await make();
    // DELETE /v1/devices/:id is a real route now; only the GET needs a stand-in.
    app.get('/v1/devices/:id', async () => ({ ok: true }));
    const res = await app.inject({ method, url });
    expect(res.statusCode).toBe(400);
    expect(res.body).toBe('{"error":"invalid_request"}');
    const out = log.text();
    expect(out).toContain('"route":null,"status":400');
    for (const banned of ['secret', '%zz', 'devices/', '/v1/%']) {
      expect(out).not.toContain(banned);
    }
    for (const line of out.split('\n').filter((l) => l.length > 0)) {
      const keys = Object.keys(JSON.parse(line)).filter((k) => !['level', 'time', 'msg'].includes(k));
      for (const k of keys) expect(['requestId', 'method', 'route', 'status', 'latency']).toContain(k);
      const route = JSON.parse(line).route;
      expect(route === undefined || route === null).toBe(true);
    }
  });

  describe('b64in', () => {
    it('accepts a canonical 32-byte value', () => {
      const raw = randomBytes(32);
      expect(b64in(toBase64Url(raw), 32)).toEqual(raw);
    });

    it.each([
      ['padding', 'AAAA=', undefined],
      ['non-url-safe characters', 'AA+/', undefined],
      ['non-zero trailing bits', `${'A'.repeat(42)}B`, 32],
      ['wrong length', toBase64Url(randomBytes(31)), 32],
      ['empty when a length is expected', '', 32],
    ])('rejects %s', (_name, value, len) => {
      expect(() => b64in(value, len)).toThrow(ApiError);
      try {
        b64in(value, len);
      } catch (e) {
        expect((e as ApiError).code).toBe('invalid_request');
      }
    });
  });

  describe('requireDevice', () => {
    async function insertDevice(token: string): Promise<{ accountId: string }> {
      const accountId = randomUUID();
      const b = Buffer.alloc(4, 1);
      await db.pool.query(
        `insert into accounts (id, username, state, salt, password_verifier, kdf_salt, kdf_ops, kdf_mem,
           recovery_verifier, identity_key, totp_secret_enc, created_at)
         values ($1, $2, 'active', $3, $3, $3, 1, 8388608, $3, $3, $3, 1)`,
        [accountId, `u_${accountId.slice(0, 8)}`, b],
      );
      await db.pool.query(
        'insert into devices (account_id, id, token_hash, created_at) values ($1, 1, $2, 1)',
        [accountId, Buffer.from(sha256(b64in(token, 32)))],
      );
      return { accountId };
    }

    async function withWhoami() {
      const m = await make();
      m.app.get('/t/whoami', { preHandler: requireDevice }, async (req) => req.device);
      return m;
    }

    it('rejects a missing, bare, unknown or deleted token with 401', async () => {
      const { app } = await withWhoami();
      const noHeader = await http(app).get('/t/whoami');
      expect(noHeader.status).toBe(401);
      expect(noHeader.body).toEqual({ error: 'invalid_credentials' });

      const bare = await app.inject({ method: 'GET', url: '/t/whoami', headers: { authorization: 'Bearer' } });
      expect(bare.statusCode).toBe(401);
      expect(bare.json()).toEqual({ error: 'invalid_credentials' });

      const malformed = await http(app).get('/t/whoami', undefined, 'not a token');
      expect(malformed.status).toBe(401);

      const random = await http(app).get('/t/whoami', undefined, toBase64Url(randomBytes(32)));
      expect(random.status).toBe(401);
      expect(random.body).toEqual({ error: 'invalid_credentials' });

      const token = toBase64Url(randomBytes(32));
      const { accountId } = await insertDevice(token);
      await db.pool.query('delete from devices where account_id = $1', [accountId]);
      const deleted = await http(app).get('/t/whoami', undefined, token);
      expect(deleted.status).toBe(401);
      expect(deleted.body).toEqual({ error: 'invalid_credentials' });
    });

    it('rejects a token whose account is not active', async () => {
      const { app } = await withWhoami();
      const token = toBase64Url(randomBytes(32));
      const { accountId } = await insertDevice(token);
      await db.pool.query("update accounts set state = 'pending' where id = $1", [accountId]);
      const res = await http(app).get('/t/whoami', undefined, token);
      expect(res.status).toBe(401);
    });

    it('accepts a valid device token and sets req.device', async () => {
      const { app } = await withWhoami();
      const token = toBase64Url(randomBytes(32));
      const { accountId } = await insertDevice(token);
      const res = await http(app).get('/t/whoami', undefined, token);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ accountId, deviceId: 1, username: `u_${accountId.slice(0, 8)}` });
    });
  });

  it('keeps IPs, tokens, usernames, bodies and query strings out of the logs', async () => {
    const { app, log } = await make();
    app.post('/t/echo', async () => ({ ok: true }));
    app.post('/t/fail', async () => {
      throw new Error('fail');
    });
    app.post('/t/auth', { preHandler: requireDevice }, async () => ({ ok: true }));
    const c = http(app);
    const opts = { ip: '198.51.100.9' };
    const body = { username: 'zed_user' };
    const results = [
      await c.post('/t/echo?q=secret', body, 'abc', opts),
      await c.post('/t/fail?q=secret', body, 'abc', opts),
      await c.post('/t/auth?q=secret', body, 'abc', opts),
      await c.post('/v1/unknown?q=secret', body, 'abc', opts),
      await c.post('/t/echo?q=secret', '{"username":"zed_user"', 'abc', opts),
    ];
    expect(results.map((r) => r.status)).toEqual([200, 500, 401, 404, 400]);
    const out = log.text();
    // The log is not empty: one line per request with the route template.
    expect(out).toContain('"route":"/t/echo"');
    expect(out).toContain('"status":401');
    for (const banned of ['198.51.100.9', 'abc', 'zed_user', 'secret']) {
      expect(out).not.toContain(banned);
    }
  });

  it('rejects bodies over 64 KiB with 413 too_large', async () => {
    const { app } = await make();
    app.post('/t/echo', async () => ({ ok: true }));
    const big = { pad: 'x'.repeat(65536) };
    const res = await http(app).post('/t/echo', big);
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'too_large' });
    const ok = await http(app).post('/t/echo', { pad: 'x'.repeat(60000) });
    expect(ok.status).toBe(200);
  });

  it('rejects invalid JSON, a wrong content type and schema failures with 400 invalid_request', async () => {
    const { app } = await make();
    app.post('/t/echo', async () => ({ ok: true }));
    app.post(
      '/t/schema',
      {
        schema: {
          body: {
            type: 'object',
            required: ['a'],
            additionalProperties: false,
            properties: { a: { type: 'string' } },
          },
        },
      },
      async () => ({ ok: true }),
    );
    const badJson = await app.inject({
      method: 'POST',
      url: '/t/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"a":',
    });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json()).toEqual({ error: 'invalid_request' });

    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/octet-stream']) {
      const res = await app.inject({
        method: 'POST',
        url: '/t/echo',
        headers: { 'content-type': type },
        payload: '{"a":"b"}',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'invalid_request' });
    }

    const schema = await http(app).post('/t/schema', { a: 1, b: 2 });
    expect(schema.status).toBe(400);
    expect(schema.body).toEqual({ error: 'invalid_request' });
    // No type coercion: a number is not silently turned into the string the schema wants.
    const coerced = await http(app).post('/t/schema', { a: 123456 });
    expect(coerced.status).toBe(400);
    const good = await http(app).post('/t/schema', { a: 'x' });
    expect(good.status).toBe(200);
  });

  it('allows only the configured CORS origins', async () => {
    const { app } = await make({ corsOrigins: ['https://app.example'] });
    const other = await app.inject({
      method: 'GET',
      url: '/v1/health',
      headers: { origin: 'https://evil.example' },
    });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    const listed = await app.inject({
      method: 'GET',
      url: '/v1/health',
      headers: { origin: 'https://app.example' },
    });
    expect(listed.headers['access-control-allow-origin']).toBe('https://app.example');
  });

  it('takes the client address from the socket, or N hops from the right of X-Forwarded-For', async () => {
    const seen: string[] = [];
    for (const trustProxy of [0, 1, 2]) {
      const app = await buildApp({
        config: testConfig({ trustProxy }),
        pool: db.pool,
        hasher: createInlineHasher(),
        logStream: logSink().stream,
      });
      apps.push(app);
      app.get('/t/ip', async (req) => ({ ip: req.ip }));
      // The client sent a forged entry; the one proxy appended the address it saw.
      const res = await app.inject({
        method: 'GET',
        url: '/t/ip',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.66, 203.0.113.5' },
      });
      seen.push(res.json().ip);
    }
    expect(seen).toEqual(['10.0.0.1', '203.0.113.5', '198.51.100.66']);
  });

  it('keys the per-IP limits by the trusted hop, so a forged X-Forwarded-For entry does not escape them', async () => {
    const app = await buildApp({
      config: testConfig({ trustProxy: 1, limits: { ...testConfig().limits, saltPerIpPerMinute: 3 } }),
      pool: db.pool,
      hasher: createInlineHasher(),
      logStream: logSink().stream,
    });
    apps.push(app);
    const salt = (xff: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/salt',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': xff },
        payload: { username: 'someone_1' },
      });
    // A new forged address every time, always behind the same real one.
    for (let i = 0; i < 3; i += 1) expect((await salt(`198.51.${i}.1, 203.0.113.5`)).statusCode).toBe(200);
    expect((await salt('198.51.99.1, 203.0.113.5')).statusCode).toBe(429);
    // Another real client (another /24) is not affected.
    expect((await salt('198.51.99.1, 192.0.2.7')).statusCode).toBe(200);
  });

  it('ignores X-Forwarded-For entirely when no proxy is trusted', async () => {
    const app = await buildApp({
      config: testConfig({ trustProxy: 0, limits: { ...testConfig().limits, saltPerIpPerMinute: 2 } }),
      pool: db.pool,
      hasher: createInlineHasher(),
      logStream: logSink().stream,
    });
    apps.push(app);
    const salt = (xff: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/salt',
        remoteAddress: '10.0.0.1',
        headers: { 'x-forwarded-for': xff },
        payload: { username: 'someone_1' },
      });
    expect((await salt('203.0.113.1')).statusCode).toBe(200);
    expect((await salt('203.0.114.1')).statusCode).toBe(200);
    expect((await salt('203.0.115.1')).statusCode).toBe(429);
  });
});
