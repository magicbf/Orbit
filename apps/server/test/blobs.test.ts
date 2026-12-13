import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { LIMITS } from '@orbit/protocol';
import { buildApp } from '../src/app';
import { sweepExpiredBlobs } from '../src/blobs/sweep';
import type { BlobStore } from '../src/blobs/store';
import type { Config } from '../src/config';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { makeFixture, signUp, type Fixture } from './helpers/fixture';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const OCTET = 'application/octet-stream';

/** An in-memory store whose operations can be made to fail. */
class FakeStore implements BlobStore {
  readonly map = new Map<string, Uint8Array>();
  failPut = false;
  failGet = false;
  failDelete = false;
  async put(id: string, bytes: Uint8Array): Promise<void> {
    if (this.failPut) throw Object.assign(new Error('SECRET-STORE-TEXT'), { code: 'STORE_PUT' });
    this.map.set(id, bytes);
  }
  async get(id: string): Promise<Uint8Array | null> {
    if (this.failGet) throw Object.assign(new Error('SECRET-STORE-TEXT'), { code: 'STORE_GET' });
    return this.map.get(id) ?? null;
  }
  async delete(id: string): Promise<void> {
    if (this.failDelete) throw Object.assign(new Error('SECRET-STORE-TEXT'), { code: 'STORE_DELETE' });
    this.map.delete(id);
  }
}

const config = (limits: Partial<Config['limits']> = {}): Config => {
  const base = testConfig();
  return { ...base, limits: { ...base.limits, signupPerHour: 1_000_000, ...limits } };
};

describe('blob routes', () => {
  let db: TestDatabase;
  let fixture: Fixture;
  const apps: FastifyInstance[] = [];
  let logs: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    fixture = await makeFixture();
  });
  beforeEach(async () => {
    logs = [];
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM blobs');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function setup(cfg: Config = config()) {
    const clock = new FakeClock();
    const store = new FakeStore();
    const app = await buildApp({
      config: cfg,
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      blobs: store,
      logStream: new Writable({
        write: (chunk, _e, cb) => {
          logs.push(String(chunk));
          cb();
        },
      }),
    });
    apps.push(app);
    const { token } = await signUp(app, clock, fixture);
    const upload = (bytes: Uint8Array | Buffer, opts: { token?: string | null; type?: string; ip?: string } = {}) =>
      app
        .inject({
          method: 'POST',
          url: '/v1/blobs',
          headers: {
            'content-type': opts.type ?? OCTET,
            ...(opts.token === null ? {} : { authorization: `Bearer ${opts.token ?? token}` }),
          },
          payload: Buffer.from(bytes),
          ...(opts.ip === undefined ? {} : { remoteAddress: opts.ip }),
        })
        .then((r) => ({ status: r.statusCode, headers: r.headers, body: r.body, json: () => JSON.parse(r.body) }));
    const download = (id: string, headers: Record<string, string> = {}, ip?: string) =>
      app.inject({ method: 'GET', url: `/v1/blobs/${id}`, headers, ...(ip === undefined ? {} : { remoteAddress: ip }) });
    return { app, clock, store, token, upload, download };
  }

  it('rejects an upload without a token and with a bad one', async () => {
    const { upload, store } = await setup();
    const none = await upload(Buffer.from('abc'), { token: null });
    expect(none.status).toBe(401);
    expect(none.json()).toEqual({ error: 'invalid_credentials' });
    expect((await upload(Buffer.from('abc'), { token: 'x'.repeat(43) })).status).toBe(401);
    expect(store.map.size).toBe(0);
  });

  it('stores an upload and serves the same bytes without sign-in', async () => {
    const { upload, download, store } = await setup();
    const bytes = Buffer.from([0, 1, 2, 255, 254, 3]);
    const up = await upload(bytes);
    expect(up.status).toBe(200);
    const { id } = up.json();
    expect(id).toMatch(ID);
    expect(Buffer.from(store.map.get(id)!)).toEqual(bytes);
    const got = await download(id);
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload).toEqual(bytes);
    expect(got.headers['content-type']).toBe(OCTET);
    expect(got.headers['cache-control']).toBe('no-store');
    // A header, even a wrong one, changes nothing.
    const withAuth = await download(id, { authorization: 'Bearer nonsense' });
    expect(withAuth.statusCode).toBe(200);
    expect(withAuth.rawPayload).toEqual(bytes);
  });

  it('keeps only id, size and expiry', async () => {
    const { upload, clock } = await setup();
    const { id } = (await upload(Buffer.from('hello'))).json();
    const cols = await db.pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'blobs' ORDER BY column_name`,
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual(['expires_at', 'id', 'size']);
    const row = (await db.pool.query('SELECT * FROM blobs WHERE id = $1', [id])).rows[0];
    expect(row).toEqual({ id, size: 5, expires_at: clock.now() + LIMITS.blobTtlMs });
  });

  it('refuses an empty body, an oversize body and a JSON body; accepts exactly the maximum', async () => {
    const { upload, store } = await setup();
    const empty = await upload(Buffer.alloc(0));
    expect(empty.status).toBe(400);
    expect(empty.json()).toEqual({ error: 'invalid_request' });
    const big = await upload(Buffer.alloc(LIMITS.maxBlobBytes + 1, 1));
    expect(big.status).toBe(413);
    expect(big.json()).toEqual({ error: 'too_large' });
    const json = await upload(Buffer.from('{"a":1}'), { type: 'application/json' });
    expect(json.status).toBe(400);
    expect(store.map.size).toBe(0);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM blobs')).rows[0].n).toBe(0);
    const max = await upload(Buffer.alloc(LIMITS.maxBlobBytes, 1));
    expect(max.status).toBe(200);
    expect(store.map.size).toBe(1);
  });

  it('answers 404 for a malformed, unknown or expired id', async () => {
    const { upload, download, clock } = await setup();
    for (const id of ['short', 'A'.repeat(22), 'a'.repeat(21) + 'B', '..%2F..%2Fetc']) {
      const r = await download(id);
      expect(r.statusCode).toBe(404);
      expect(JSON.parse(r.body)).toEqual({ error: 'not_found' });
    }
    const { id } = (await upload(Buffer.from('x'))).json();
    expect((await download(id)).statusCode).toBe(200);
    clock.advance(LIMITS.blobTtlMs);
    const gone = await download(id);
    expect(gone.statusCode).toBe(404);
    expect(JSON.parse(gone.body)).toEqual({ error: 'not_found' });
  });

  it('limits uploads per account per hour', async () => {
    const { upload, store } = await setup(config({ blobUploadsPerAccountPerHour: 3 }));
    for (let i = 0; i < 3; i++) expect((await upload(Buffer.from('x'))).status).toBe(200);
    const res = await upload(Buffer.from('x'));
    expect(res.status).toBe(429);
    expect(res.json()).toEqual({ error: 'rate_limited' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(store.map.size).toBe(3);
  });

  it('limits upload bytes per account per day', async () => {
    const MIB = 1024 * 1024;
    const { upload, store } = await setup(config({ blobBytesPerAccountPerDay: 3 * MIB }));
    expect((await upload(Buffer.alloc(2 * MIB, 1))).status).toBe(200);
    const res = await upload(Buffer.alloc(MIB + 1, 1));
    expect(res.status).toBe(429);
    expect(res.json()).toEqual({ error: 'rate_limited' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(store.map.size).toBe(1);
    expect((await upload(Buffer.alloc(MIB, 1))).status).toBe(200);
  });

  it('limits downloads per IP prefix', async () => {
    const { upload, download } = await setup(config({ blobDownloadsPerIpPerHour: 2 }));
    const { id } = (await upload(Buffer.from('x'))).json();
    expect((await download(id, {}, '10.1.2.3')).statusCode).toBe(200);
    expect((await download(id, {}, '10.1.2.4')).statusCode).toBe(200);
    const res = await download(id, {}, '10.1.2.5');
    expect(res.statusCode).toBe(429);
    expect(JSON.parse(res.body)).toEqual({ error: 'rate_limited' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await download(id, {}, '10.9.9.9')).statusCode).toBe(200);
  });

  it('sweeps expired blobs from store and table, keeps live ones, retries a failed delete', async () => {
    const { upload, clock, store } = await setup();
    const old = (await upload(Buffer.from('old'))).json().id as string;
    clock.advance(LIMITS.blobTtlMs / 2);
    const fresh = (await upload(Buffer.from('fresh'))).json().id as string;
    clock.advance(LIMITS.blobTtlMs / 2);
    store.failDelete = true;
    expect(await sweepExpiredBlobs(db.pool, store, clock.now())).toBe(0);
    expect((await db.pool.query('SELECT id FROM blobs WHERE id = $1', [old])).rows.length).toBe(1);
    store.failDelete = false;
    expect(await sweepExpiredBlobs(db.pool, store, clock.now())).toBe(1);
    expect(store.map.has(old)).toBe(false);
    expect(store.map.has(fresh)).toBe(true);
    expect((await db.pool.query('SELECT id FROM blobs')).rows.map((r) => r.id)).toEqual([fresh]);
  });

  it('logs a failed sweep delete with the code only, never the blob id or the store text', async () => {
    const { app, upload, clock, store } = await setup();
    const old = (await upload(Buffer.from('old'))).json().id as string;
    clock.advance(LIMITS.blobTtlMs + 1);
    store.failDelete = true;
    expect(await sweepExpiredBlobs(db.pool, store, clock.now(), app.log)).toBe(0);
    const all = logs.join('');
    expect(all).toContain('blob delete failed');
    expect(all).toContain('STORE_DELETE');
    expect(all).not.toContain(old);
    expect(all).not.toContain('SECRET-STORE-TEXT');
  });

  it('answers 500 internal on a store failure and logs only the code', async () => {
    const { upload, download, store } = await setup();
    const { id } = (await upload(Buffer.from('x'))).json();
    store.failPut = true;
    const up = await upload(Buffer.from('y'));
    expect(up.status).toBe(500);
    expect(up.json()).toEqual({ error: 'internal' });
    expect((await db.pool.query('SELECT count(*)::int AS n FROM blobs')).rows[0].n).toBe(1);
    store.failGet = true;
    const dl = await download(id);
    expect(dl.statusCode).toBe(500);
    expect(JSON.parse(dl.body)).toEqual({ error: 'internal' });
    const all = logs.join('');
    expect(all).toContain('STORE_PUT');
    expect(all).toContain('STORE_GET');
    expect(all).not.toContain('SECRET-STORE-TEXT');
    expect(all).not.toContain(id);
  });
});
