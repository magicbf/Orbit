import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { derivePasswordAuthKey, fromBase64Url, randomBytes, solvePow, toBase64Url } from '@orbit/crypto';
import { ERROR_STATUS, schemas, USERNAME_PATTERN, WS_CLOSE } from '@orbit/protocol';
import { buildApp } from '../src/app';
import { createInlineHasher, createPoolHasher, type PoolHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { recoverAccount } from './helpers/flows';
import {
  accountBody,
  backupWire,
  beginSignup,
  confirmBody,
  login,
  makeFixture,
  oneTimePreKeysWire,
  signedListWire,
  signedPreKeyWire,
  signUp,
  totpCode,
  type Fixture,
} from './helpers/fixture';
import { http, type HttpResponse } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';
import { closeAllSockets, openSocket, waitFor, type TestSocket } from './helpers/ws';
import { queueDepth } from '../src/queue';

const STEP_MS = 30_000;
const b = toBase64Url;

const KNOWN_CODES = new Set<string>(Object.keys(ERROR_STATUS));
/** Statuses a garbage request may get (the brief's set). */
const GARBAGE_STATUSES = new Set([400, 401, 404, 413, 429]);
/** Statuses any documented client error may have; used for requests that pass the schema. */
const DOCUMENTED_4XX = new Set(
  [...Object.values(ERROR_STATUS), 404].filter((s) => s >= 400 && s < 500),
);

const generous = () =>
  testConfig({
    limits: {
      ...testConfig().limits,
      signupPerHour: 1_000_000,
      failuresPerUsernamePerHour: 1_000_000,
      failuresPerIpPerHour: 1_000_000,
      saltPerIpPerMinute: 1_000_000,
    },
  });

function quiet(): Writable {
  return new Writable({ write: (_c, _e, cb) => cb() });
}

function isErrorBody(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  const code = (body as { error?: unknown }).error;
  return keys.length === 1 && typeof code === 'string' && KNOWN_CODES.has(code);
}

interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** The URL sent; `/v1/devices/999` names a device that does not exist. */
  url: string;
  /** The Fastify route pattern, to check the route exists. */
  pattern: string;
  auth: boolean;
  /** Request body schema; routes without one ignore their body (their only failure is auth). */
  schema?: { type: string; properties?: Record<string, any> };
}

// `GET /v1/messages/ws` is not in this table: it is an upgrade, not a plain HTTP route (a plain GET is
// 404 `invalid_request`, see ws.test.ts). Its garbage frames are tested in 'websocket garbage' below.
const ROUTES: Route[] = [
  { method: 'GET', url: '/v1/health', pattern: '/v1/health', auth: false },
  { method: 'GET', url: '/v1/signup/challenge', pattern: '/v1/signup/challenge', auth: false },
  { method: 'POST', url: '/v1/accounts', pattern: '/v1/accounts', auth: false, schema: schemas.createAccount },
  { method: 'POST', url: '/v1/accounts/confirm', pattern: '/v1/accounts/confirm', auth: false, schema: schemas.confirmAccount },
  { method: 'POST', url: '/v1/auth/salt', pattern: '/v1/auth/salt', auth: false, schema: schemas.salt },
  { method: 'POST', url: '/v1/login', pattern: '/v1/login', auth: false, schema: schemas.login },
  { method: 'GET', url: '/v1/devices', pattern: '/v1/devices', auth: true },
  { method: 'DELETE', url: '/v1/devices/999', pattern: '/v1/devices/:id', auth: true },
  { method: 'PUT', url: '/v1/device-list', pattern: '/v1/device-list', auth: true, schema: schemas.putDeviceList },
  { method: 'PUT', url: '/v1/keys', pattern: '/v1/keys', auth: true, schema: schemas.putKeys },
  { method: 'GET', url: '/v1/keys/count', pattern: '/v1/keys/count', auth: true },
  { method: 'GET', url: '/v1/bundles/nobody', pattern: '/v1/bundles/:username', auth: true },
  { method: 'POST', url: '/v1/messages/nobody', pattern: '/v1/messages/:username', auth: true, schema: schemas.sendMessages },
  { method: 'PUT', url: '/v1/backup', pattern: '/v1/backup', auth: true, schema: schemas.putBackup },
  { method: 'GET', url: '/v1/backup', pattern: '/v1/backup', auth: true },
  { method: 'PUT', url: '/v1/password', pattern: '/v1/password', auth: true, schema: schemas.putPassword },
  { method: 'PUT', url: '/v1/recovery', pattern: '/v1/recovery', auth: true, schema: schemas.putRecovery },
  { method: 'POST', url: '/v1/recovery/start', pattern: '/v1/recovery/start', auth: false, schema: schemas.recoveryStart },
  { method: 'POST', url: '/v1/recovery/finish', pattern: '/v1/recovery/finish', auth: false, schema: schemas.recoveryFinish },
  { method: 'DELETE', url: '/v1/account', pattern: '/v1/account', auth: true, schema: schemas.deleteAccount },
];

/** A body with every property of `schema` set to `leaf`; with `deep`, nested objects and arrays of objects are built out. */
function shape(schema: Route['schema'], leaf: unknown, deep: boolean): Record<string, unknown> {
  const props = schema?.properties ?? { x: {} };
  const out: Record<string, unknown> = {};
  for (const [key, sub] of Object.entries(props)) {
    if (deep && sub.type === 'object') out[key] = shape(sub, leaf, true);
    else if (deep && sub.type === 'array' && sub.items?.type === 'object') out[key] = [shape(sub.items, leaf, true)];
    else out[key] = leaf;
  }
  return out;
}

interface Variant {
  name: string;
  payload: string;
  contentType: string;
}

const JSON_TYPE = 'application/json';
const VALUES: [string, unknown][] = [
  ['empty string', ''],
  ['5000 characters', 'a'.repeat(5000)],
  ['padded base64', `${'A'.repeat(43)}=`],
  ['standard base64 with +/', `${'A'.repeat(41)}+/`],
  ['a NUL character', 'a\u0000b'],
  ['a lone surrogate', 'a\ud800b'],
  ['an astral character', '\u{1F600}'],
  ['-1', -1],
  ['1e99', 1e99],
  ['20000-element array', new Array<number>(20_000).fill(0)],
];

function variantsFor(route: Route): Variant[] {
  const out: Variant[] = [
    { name: 'empty body', payload: '', contentType: JSON_TYPE },
    { name: 'null', payload: 'null', contentType: JSON_TYPE },
    { name: '[]', payload: '[]', contentType: JSON_TYPE },
    { name: '"x"', payload: '"x"', contentType: JSON_TYPE },
    { name: 'invalid JSON', payload: '{"a":', contentType: JSON_TYPE },
    { name: 'text/plain', payload: '{"a":1}', contentType: 'text/plain' },
    { name: '__proto__ key', payload: '{"__proto__":{"x":1}}', contentType: JSON_TYPE },
    { name: 'constructor key', payload: '{"constructor":{"prototype":{"x":1}}}', contentType: JSON_TYPE },
    { name: '30000-deep array', payload: `${'['.repeat(30_000)}${']'.repeat(30_000)}`, contentType: JSON_TYPE },
  ];
  for (const [label, leaf] of VALUES) {
    out.push({ name: `every field ${label}`, payload: JSON.stringify(shape(route.schema, leaf, false)), contentType: JSON_TYPE });
    if (route.schema !== undefined) {
      out.push({ name: `every nested field ${label}`, payload: JSON.stringify(shape(route.schema, leaf, true)), contentType: JSON_TYPE });
    }
  }
  return out;
}

async function send(
  app: FastifyInstance,
  route: Route,
  token: string | undefined,
  v: { payload: string; contentType: string },
  url: string = route.url,
): Promise<{ status: number; text: string; body: unknown }> {
  const headers: Record<string, string> = { 'content-type': v.contentType };
  if (token !== undefined) headers['authorization'] = `Bearer ${token}`;
  const res = await app.inject({ method: route.method, url, headers, payload: v.payload });
  let body: unknown = undefined;
  try {
    body = JSON.parse(res.body);
  } catch {
    body = res.body;
  }
  return { status: res.statusCode, text: res.body, body };
}

/** A body that passes the schema's shape rules but means nothing, in three flavours. */
type Flavor = 'zeros' | 'noncanonical' | 'extreme';

function fill(s: any, flavor: Flavor, key = ''): unknown {
  switch (s.type) {
    case 'object':
      return Object.fromEntries(Object.entries(s.properties as Record<string, any>).map(([k, v]) => [k, fill(v, flavor, k)]));
    case 'array':
      return [fill(s.items, flavor)];
    case 'integer': {
      // Integers with no schema maximum (versions, the nonce) go to 1e99, far past bigint.
      const max: number = s.maximum ?? 1e99;
      return flavor === 'extreme' ? max : Math.min(99, max);
    }
    default: {
      if (s.pattern === `^[0-9]{6}$`) return '000000';
      if (s.pattern === USERNAME_PATTERN.source || key === 'username') {
        return flavor === 'extreme' && key === 'username' ? 'a'.repeat(255) : 'zz_user';
      }
      if (s.pattern !== '^[A-Za-z0-9_-]+$') return 'x';
      // A fixed-size base64url field, or (no minLength) a backup box that starts 0x01.
      const text = s.minLength === undefined ? `AQ${'A'.repeat(64)}` : 'A'.repeat(s.minLength);
      return flavor === 'noncanonical' ? `${text.slice(0, -1)}B` : text;
    }
  }
}

const SERVER_DIR = fileURLToPath(new URL('..', import.meta.url));

async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  probe.close();
  await once(probe, 'close');
  return port;
}

describe('hardening', () => {
  let db: TestDatabase;
  let base: Fixture;
  const apps: FastifyInstance[] = [];
  const pools: PoolHasher[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    base = await makeFixture();
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await closeAllSockets();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await Promise.all(pools.splice(0).map((p) => p.close()));
    await db.drop();
  });

  const fx = (username: string): Fixture => ({ ...base, username });

  async function make(config = generous(), logStream: NodeJS.WritableStream = quiet()) {
    const clock = new FakeClock();
    const app = await buildApp({
      config,
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream,
    });
    apps.push(app);
    return { app, clock };
  }

  describe('garbage never gives a 5xx', () => {
    it('lists exactly the 20 routes, all registered', async () => {
      const { app } = await make();
      expect(ROUTES).toHaveLength(20);
      for (const r of ROUTES) expect(app.hasRoute({ method: r.method, url: r.pattern }), `${r.method} ${r.pattern}`).toBe(true);
    });

    it.each(ROUTES)('$method $url, with and without a valid token', async (route) => {
      const { app, clock } = await make();
      const alice = await signUp(app, clock, fx('garbage_user'));
      const tokens: (string | undefined)[] = route.auth ? [alice.token, undefined] : [undefined];
      const failures: string[] = [];
      let sent = 0;

      for (const token of tokens) {
        for (const v of variantsFor(route)) {
          const res = await send(app, route, token, v);
          sent += 1;
          const label = `${token === undefined ? 'no token' : 'token'}: ${v.name} -> ${res.status} ${res.text.slice(0, 80)}`;
          // Routes that read no body succeed whatever it holds. The salt route answers any string, a
          // malformed name included, with a fake salt: that is the enumeration defence, not a leak.
          const isSalt = route.url === '/v1/auth/salt' && res.status === 200 && /^\{"salt":"[A-Za-z0-9_-]{22}"\}$/.test(res.text);
          const success = isSalt || (route.schema === undefined && (res.status === 200 || res.status === 204));
          if (res.status >= 500) failures.push(label);
          else if (!success && !(GARBAGE_STATUSES.has(res.status) && isErrorBody(res.body))) failures.push(label);
          // Messages never echo input.
          else if (res.text.includes('aaaaaaaa')) failures.push(`echoed input: ${label}`);
        }
      }
      expect(sent).toBe(tokens.length * variantsFor(route).length);
      expect(failures).toEqual([]);
    });

    it('answers a malformed device id in the path with 400 and no echo', async () => {
      const { app, clock } = await make();
      const alice = await signUp(app, clock, fx('garbage_user'));
      const ids = ['x', 'a'.repeat(5000), 'AA%3D%3D', '%2B%2F', '-1', '1e99', '1.5', '01', '99999999999', '%201', '%', '%ZZ'];
      for (const id of ids) {
        const res = await app.inject({ method: 'DELETE', url: `/v1/devices/${id}`, headers: { authorization: `Bearer ${alice.token}` } });
        expect(res.statusCode, id.slice(0, 20)).toBe(400);
        expect(JSON.parse(res.body), id.slice(0, 20)).toEqual({ error: 'invalid_request' });
        const anon = await app.inject({ method: 'DELETE', url: `/v1/devices/${id}` });
        expect([400, 401], id.slice(0, 20)).toContain(anon.statusCode);
        expect(isErrorBody(JSON.parse(anon.body))).toBe(true);
      }
      // The device is still there.
      expect((await http(app).get('/v1/devices', undefined, alice.token)).body.devices).toHaveLength(1);
    });

    it('answers unknown routes with 404 and bad URLs with 400, never echoing the path', async () => {
      const { app } = await make();
      for (const [method, url] of [['GET', '/nope'], ['GET', '/v1/nope?secret=1'], ['PATCH', '/v1/login'], ['POST', '/v1/health']] as const) {
        const res = await app.inject({ method, url });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
        expect(JSON.parse(res.body)).toEqual({ error: 'invalid_request' });
      }
      for (const url of ['/v1/%zz', '/v1/devices/%E0%A4%A', '/%']) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(400);
        expect(JSON.parse(res.body)).toEqual({ error: 'invalid_request' });
        expect(res.body).not.toContain('zz');
      }
    });

    it('answers requests that pass the schema but mean nothing with a documented 4xx', async () => {
      const { app, clock } = await make();
      const alice = await signUp(app, clock, fx('garbage_user'));
      const seen = new Set<number>();
      const failures: string[] = [];
      for (const route of ROUTES.filter((r) => r.schema !== undefined)) {
        for (const flavor of ['zeros', 'noncanonical', 'extreme'] as const) {
          const res = await send(
            app,
            route,
            route.auth ? alice.token : undefined,
            { payload: JSON.stringify(fill(route.schema, flavor)), contentType: JSON_TYPE },
          );
          seen.add(res.status);
          // The salt route answers any username string with a (real or fake) salt.
          if (route.url === '/v1/auth/salt' && res.status === 200) continue;
          if (!DOCUMENTED_4XX.has(res.status) || !isErrorBody(res.body)) {
            failures.push(`${route.method} ${route.url} ${flavor} -> ${res.status} ${res.text.slice(0, 80)}`);
          }
        }
      }
      expect(failures).toEqual([]);
      // The requests reached the handlers, not only the schema: credentials and signatures were checked.
      expect([...seen].sort()).toEqual(expect.arrayContaining([400, 401, 409, 422]));
      // Nothing above changed the account.
      const devices = await http(app).get('/v1/devices', undefined, alice.token);
      expect(devices.body.deviceListVersion).toBe(1);
      expect((await http(app).get('/v1/backup', undefined, alice.token)).body.version).toBe(1);
    });

    it('answers a hostile username in the path of bundles and sends with 404 or 400, never a 5xx', async () => {
      const { app, clock } = await make();
      const alice = await signUp(app, clock, fx('garbage_user'));
      const names = ['Nobody', 'b0b!', 'a'.repeat(2000), '%00', 'a%00b', '%F0%9F%98%80', '%E2%84%AA', '%20', '..', '%2e%2e', 'null', '__proto__'];
      const send = JSON.stringify({ deviceListVersion: 1, messages: [] });
      for (const name of names) {
        const label = name.slice(0, 20);
        const got = await app.inject({ method: 'GET', url: `/v1/bundles/${name}`, headers: { authorization: `Bearer ${alice.token}` } });
        expect([400, 404], `bundles ${label}`).toContain(got.statusCode);
        expect(isErrorBody(JSON.parse(got.body)), `bundles ${label}`).toBe(true);
        const posted = await app.inject({
          method: 'POST',
          url: `/v1/messages/${name}`,
          headers: { authorization: `Bearer ${alice.token}`, 'content-type': JSON_TYPE },
          payload: send,
        });
        expect([400, 404], `messages ${label}`).toContain(posted.statusCode);
        expect(isErrorBody(JSON.parse(posted.body)), `messages ${label}`).toBe(true);
        for (const res of [got, posted]) expect(res.body, label).not.toContain('aaaaaaaa');
      }
    });

    it('rejects a non-canonical base64url spelling of an otherwise valid value', async () => {
      const { app, clock } = await make();
      const alice = await signUp(app, clock, fx('garbage_user'));
      const body = { currentAuthKey: `${'A'.repeat(42)}B`, newSalt: 'A'.repeat(22), newAuthKey: 'A'.repeat(43) };
      const res = await http(app).put('/v1/password', body, alice.token);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
    });
  });

  describe('websocket garbage', () => {
    /** Every text frame the garbage list has, plus the same leaf values inside auth and ack frames. */
    function garbageFrames(): { name: string; payload: string | Buffer; binary: boolean }[] {
      const out: { name: string; payload: string | Buffer; binary: boolean }[] = [
        { name: 'empty text', payload: '', binary: false },
        { name: 'null', payload: 'null', binary: false },
        { name: '[]', payload: '[]', binary: false },
        { name: '"x"', payload: '"x"', binary: false },
        { name: 'invalid JSON', payload: '{"a":', binary: false },
        { name: 'unknown type', payload: '{"a":1}', binary: false },
        { name: '__proto__ key', payload: '{"__proto__":{"x":1}}', binary: false },
        { name: 'constructor key', payload: '{"constructor":{"prototype":{"x":1}}}', binary: false },
        { name: '30000-deep array', payload: `${'['.repeat(30_000)}${']'.repeat(30_000)}`, binary: false },
        { name: 'binary', payload: Buffer.from([0, 1, 2, 255]), binary: true },
        { name: 'empty binary', payload: Buffer.alloc(0), binary: true },
      ];
      for (const [label, leaf] of VALUES) {
        for (const [shapeName, frame] of [
          ['auth', { type: 'auth', token: leaf }],
          ['ack', { type: 'ack', ids: leaf }],
          ['ack list', { type: 'ack', ids: [leaf] }],
          ['type', { type: leaf, token: leaf, ids: leaf }],
        ] as const) {
          out.push({ name: `${shapeName} with ${label}`, payload: JSON.stringify(frame), binary: false });
        }
      }
      return out;
    }

    /** The close codes garbage may end in: 1009 is the library's own frame-size limit. */
    const CLOSES = new Set<number>([WS_CLOSE.unauthorized, WS_CLOSE.protocol, 1009]);

    async function expectClosed(s: TestSocket, name: string, failures: string[]): Promise<void> {
      const closed = await s.waitForClose(10_000);
      if (!CLOSES.has(closed.code) || closed.reason.includes('aaaaaaaa')) failures.push(`${name}: ${closed.code} ${closed.reason.slice(0, 40)}`);
    }

    it('closes every garbage frame sent before authentication, and the server keeps serving', async () => {
      const { app, clock } = await make();
      const user = await signUp(app, clock, fx('garbage_user'));
      const failures: string[] = [];
      for (const frame of garbageFrames()) {
        const s = await openSocket(app);
        await s.opened;
        s.send(frame.payload, frame.binary);
        await expectClosed(s, `before auth: ${frame.name}`, failures);
      }
      expect(failures).toEqual([]);
      expect((await http(app).get('/v1/health')).body).toEqual({ ok: true });
      // A real client still gets in.
      const good = await openSocket(app, { token: user.token });
      await good.waitFor((x) => x.frames.some((f) => f.type === 'ready'));
      expect(good.closed).toBeNull();
    });

    it('closes every garbage frame sent after authentication, and the server keeps serving', async () => {
      const { app, clock } = await make();
      const user = await signUp(app, clock, fx('garbage_user'));
      const failures: string[] = [];
      for (const frame of garbageFrames()) {
        const s = await openSocket(app, { token: user.token });
        await s.waitFor((x) => x.frames.some((f) => f.type === 'ready'), 10_000);
        s.send(frame.payload, frame.binary);
        await expectClosed(s, `after auth: ${frame.name}`, failures);
      }
      expect(failures).toEqual([]);
      expect((await http(app).get('/v1/health')).body).toEqual({ ok: true });
      const good = await openSocket(app, { token: user.token });
      await good.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));
      expect(good.closed).toBeNull();
    });
  });

  describe('body limits', () => {
    const BACKUP_LIMIT = 6_291_456;

    it('caps ordinary routes at 64 KiB', async () => {
      const { app, clock } = await make();
      const alice = await signUp(app, clock, fx('garbage_user'));
      const big = JSON.stringify({ username: 'x'.repeat(70_000) });
      const anon = await app.inject({ method: 'POST', url: '/v1/login', headers: { 'content-type': JSON_TYPE }, payload: big });
      expect(anon.statusCode).toBe(413);
      expect(JSON.parse(anon.body)).toEqual({ error: 'too_large' });
      const authed = await app.inject({
        method: 'PUT',
        url: '/v1/device-list',
        headers: { 'content-type': JSON_TYPE, authorization: `Bearer ${alice.token}` },
        payload: big,
      });
      expect(authed.statusCode).toBe(413);
    });

    it('gives PUT /v1/backup, PUT /v1/recovery and POST /v1/recovery/finish 6 MiB', async () => {
      const { app, clock } = await make();
      const alice = await signUp(app, clock, fx('garbage_user'));
      const authorization = `Bearer ${alice.token}`;
      const roomy = (obj: object, pad: number) => JSON.stringify({ ...obj, backup: 'A'.repeat(pad) });
      const key = 'A'.repeat(43);
      const cases: { method: 'PUT' | 'POST'; url: string; auth: boolean; fields: object }[] = [
        { method: 'PUT', url: '/v1/backup', auth: true, fields: { baseVersion: 1 } },
        { method: 'PUT', url: '/v1/recovery', auth: true, fields: { currentAuthKey: key, newRecoveryAuthKey: key, baseVersion: 1 } },
        {
          method: 'POST',
          url: '/v1/recovery/finish',
          auth: false,
          fields: {
            username: 'zz_user', recoveryAuthKey: key, newSalt: 'A'.repeat(22), newAuthKey: key, code: '000000',
            signedPreKey: { id: 1, publicKey: key, signature: 'A'.repeat(86) }, oneTimePreKeys: [],
            signedDeviceList: { username: 'zz_user', version: 1, deviceIds: [1], signature: 'A'.repeat(86) },
            backupBaseVersion: 1,
          },
        },
      ];
      for (const c of cases) {
        const headers: Record<string, string> = { 'content-type': JSON_TYPE };
        if (c.auth) headers['authorization'] = authorization;
        // About 5 MB: over the default limit, under the route's. It reaches the handler, which rejects it.
        const under = await app.inject({ method: c.method, url: c.url, headers, payload: roomy(c.fields, 5_000_000) });
        expect([400, 401], `${c.url} under: ${under.body.slice(0, 60)}`).toContain(under.statusCode);
        // Past 6 MiB it is refused before parsing.
        const over = await app.inject({ method: c.method, url: c.url, headers, payload: roomy(c.fields, BACKUP_LIMIT) });
        expect(over.statusCode, c.url).toBe(413);
        expect(JSON.parse(over.body)).toEqual({ error: 'too_large' });
      }
    });
  });

  describe('enumeration equivalence', () => {
    /** The status, the body and the set of header names, without `date` and `content-length`. */
    const shapeOf = (res: HttpResponse) => ({
      status: res.status,
      body: res.body,
      headers: Object.keys(res.headers)
        .filter((h) => h !== 'date' && h !== 'content-length')
        .sort(),
    });

    /** One active account, one pending, one deleted and one unknown name. */
    async function population() {
      const { app, clock } = await make();
      const active = fx('enum_active');
      const pending = fx('enum_pending');
      const deleted = fx('enum_deleted');
      const unknown = fx('enum_unknown');
      const a = await signUp(app, clock, active);
      const gone = await signUp(app, clock, deleted);
      const p = await beginSignup(app, clock, pending);
      expect(p.status).toBe(200);
      clock.advance(STEP_MS);
      const del = await http(app).del(
        '/v1/account',
        { authKey: b(deleted.authKey), code: totpCode(gone.totpSecret, clock.now()) },
        gone.token,
      );
      expect(del.status).toBe(204);
      clock.advance(STEP_MS);
      return { app, clock, active, pending, deleted, unknown, a, pendingSecret: p.body.totp.secret as string };
    }

    /** A code that matches none of the accepted steps for `secret`. */
    function wrongCode(secret: string, clock: FakeClock): string {
      const valid = [-1, 0, 1].map((d) => totpCode(secret, clock.now() + d * STEP_MS));
      for (let n = 0; ; n += 1) {
        const candidate = String(n).padStart(6, '0');
        if (!valid.includes(candidate)) return candidate;
      }
    }

    const wrongKey = () => randomBytes(32);
    let ipCounter = 0;
    const freshIp = () => `203.0.${(ipCounter += 1)}.9`;

    it('login answers unknown, pending, deleted and wrong-credential cases alike', async () => {
      const { app, clock, active, pending, deleted, unknown, a, pendingSecret } = await population();
      const client = http(app);
      const attempt = (username: string, authKey: Uint8Array, code: string) =>
        client.post('/v1/login', { username, authKey: b(authKey), code }, undefined, { ip: freshIp() });
      const cases: [string, HttpResponse][] = [
        ['unknown', await attempt(unknown.username, unknown.authKey, '000000')],
        ['pending, right password and code', await attempt(pending.username, pending.authKey, totpCode(pendingSecret, clock.now()))],
        ['deleted, right password', await attempt(deleted.username, deleted.authKey, '000000')],
        ['active, wrong password, right code', await attempt(active.username, wrongKey(), totpCode(a.totpSecret, clock.now()))],
        ['active, right password, wrong code', await attempt(active.username, active.authKey, wrongCode(a.totpSecret, clock))],
        ['active, wrong password and code', await attempt(active.username, wrongKey(), wrongCode(a.totpSecret, clock))],
        ['invalid name: space', await attempt(' enum_active', active.authKey, totpCode(a.totpSecret, clock.now()))],
        ['invalid name: accent', await attempt('enum_activé', active.authKey, totpCode(a.totpSecret, clock.now()))],
        ['invalid name: Kelvin sign', await attempt('enum_active\u212A', active.authKey, '000000')],
      ];
      const first = shapeOf(cases[0]![1]);
      expect(first.status).toBe(401);
      expect(first.body).toEqual({ error: 'invalid_credentials' });
      for (const [name, res] of cases) expect(shapeOf(res), name).toEqual(first);
      // The right credentials still work, so the answers above were not a blanket refusal.
      expect((await login(app, active, a.totpSecret, clock)).status).toBe(200);
    });

    it('recovery/start answers unknown, pending, deleted and wrong-key cases alike', async () => {
      const { app, active, pending, deleted, unknown } = await population();
      const client = http(app);
      const attempt = (username: string, key: Uint8Array) =>
        client.post('/v1/recovery/start', { username, recoveryAuthKey: b(key) }, undefined, { ip: freshIp() });
      const cases: [string, HttpResponse][] = [
        ['unknown', await attempt(unknown.username, unknown.recoveryAuthKey)],
        ['pending, right key', await attempt(pending.username, pending.recoveryAuthKey)],
        ['deleted, right key', await attempt(deleted.username, deleted.recoveryAuthKey)],
        ['active, wrong key', await attempt(active.username, wrongKey())],
        ['invalid name', await attempt(' enum_active', active.recoveryAuthKey)],
      ];
      const first = shapeOf(cases[0]![1]);
      expect(first.status).toBe(401);
      expect(first.body).toEqual({ error: 'invalid_credentials' });
      for (const [name, res] of cases) expect(shapeOf(res), name).toEqual(first);
      expect((await attempt(active.username, active.recoveryAuthKey)).status).toBe(200);
    });

    it('confirm answers unknown, active, deleted and wrong-credential cases alike', async () => {
      const { app, clock, active, pending, deleted, unknown, a, pendingSecret } = await population();
      const client = http(app);
      const attempt = (f: Fixture, over: Record<string, unknown>) =>
        client.post('/v1/accounts/confirm', { ...confirmBody(f, '000000'), ...over }, undefined, { ip: freshIp() });
      const cases: [string, HttpResponse][] = [
        ['unknown', await attempt(unknown, {})],
        ['active', await attempt(active, { code: totpCode(a.totpSecret, clock.now()) })],
        ['deleted', await attempt(deleted, {})],
        ['pending, wrong password', await attempt(pending, { authKey: b(wrongKey()), code: totpCode(pendingSecret, clock.now()) })],
        ['pending, right password, wrong code', await attempt(pending, { code: wrongCode(pendingSecret, clock) })],
        ['invalid name', await attempt(fx(' enum_pending'), { code: totpCode(pendingSecret, clock.now()) })],
      ];
      const first = shapeOf(cases[0]![1]);
      expect(first.status).toBe(401);
      expect(first.body).toEqual({ error: 'invalid_credentials' });
      for (const [name, res] of cases) expect(shapeOf(res), name).toEqual(first);
      // The pending account is still pending: nothing above confirmed it.
      expect((await attempt(pending, { code: totpCode(pendingSecret, clock.now()) })).status).toBe(200);
    });

    it('salt answers unknown, pending, deleted and active names with the same shape', async () => {
      const { app, active, pending, deleted, unknown } = await population();
      const client = http(app);
      const ask = (username: string) => client.post('/v1/auth/salt', { username }, undefined, { ip: freshIp() });
      const cases: [string, HttpResponse][] = [
        ['unknown', await ask(unknown.username)],
        ['pending', await ask(pending.username)],
        ['deleted', await ask(deleted.username)],
        ['active', await ask(active.username)],
        ['invalid name', await ask(' enum_active')],
        ['very long name', await ask('n'.repeat(255))],
      ];
      const shapeWithoutSalt = (res: HttpResponse) => ({
        status: res.status,
        keys: Object.keys(res.body),
        saltLength: res.body.salt.length,
        headers: shapeOf(res).headers,
      });
      const first = shapeWithoutSalt(cases[0]![1]);
      expect(first).toMatchObject({ status: 200, keys: ['salt'], saltLength: 22 });
      for (const [name, res] of cases) expect(shapeWithoutSalt(res), name).toEqual(first);
      // The active account's salt is its real one; the others are fake and differ from it.
      expect(cases[3]![1].body.salt).toBe(b(active.salt));
      expect(new Set(cases.slice(0, 3).map(([, r]) => r.body.salt)).size).toBe(3);
    });

    it('sign-up answers taken, pending and retired names alike', async () => {
      const { app, clock, active, pending, deleted } = await population();
      const client = http(app);
      const attempt = async (f: Fixture) => {
        const ip = freshIp();
        const issued = await client.get('/v1/signup/challenge', undefined, undefined, { ip });
        const nonce = solvePow(fromBase64Url(issued.body.challenge), issued.body.difficultyBits);
        return client.post('/v1/accounts', accountBody(f, { challenge: issued.body.challenge, nonce }), undefined, { ip });
      };
      const cases: [string, HttpResponse][] = [
        ['taken', await attempt(active)],
        ['pending', await attempt(pending)],
        ['retired', await attempt(deleted)],
        ['taken, other spelling', await attempt(fx('ENUM_ACTIVE'))],
      ];
      const first = shapeOf(cases[0]![1]);
      expect(first.status).toBe(409);
      expect(first.body).toEqual({ error: 'username_unavailable' });
      for (const [name, res] of cases) expect(shapeOf(res), name).toEqual(first);
      // A free name still works.
      expect((await attempt(fx('enum_free'))).status).toBe(200);
      clock.advance(STEP_MS);
    });
  });

  describe('logs over a whole life', () => {
    const IP = '198.51.100.9';

    /** Every encoding of `bytes` a client or server might have written. */
    function encodings(bytes: Uint8Array): string[] {
      const buf = Buffer.from(bytes);
      const std = buf.toString('base64');
      return [std, std.replace(/=+$/, ''), buf.toString('base64url'), buf.toString('hex'), buf.toString('hex').toUpperCase()];
    }

    function logSink() {
      const lines: string[] = [];
      let pending = '';
      const stream = new Writable({
        write(chunk, _e, cb) {
          pending += String(chunk);
          const parts = pending.split('\n');
          pending = parts.pop() as string;
          lines.push(...parts);
          cb();
        },
      });
      return { stream, lines, text: () => lines.join('\n') };
    }

    it('keeps names, addresses, tokens, keys and secrets out of the log', async () => {
      const log = logSink();
      const { app, clock } = await make(generous(), log.stream);
      const f = fx('LogLife_Alice');
      const o = { ip: IP };
      const client = http(app);
      const secrets: string[] = [];
      const keep = (...bytes: Uint8Array[]) => {
        for (const x of bytes) secrets.push(...encodings(x));
      };
      const keepText = (...text: string[]) => secrets.push(...text);
      const base32Bytes = (s: string) => fromBase32(s);

      keep(f.authKey, f.recoveryAuthKey, f.backupKey, f.salt, f.identity.signing.publicKey);
      keepText(f.password, f.recoveryCode);

      // Sign up (begin and confirm), from the address under test.
      const first = await signUp(app, clock, f, o);
      keep(fromBase64Url(first.token));
      keepText(first.token, first.totpSecret);
      keep(base32Bytes(first.totpSecret));

      // A second login, a wrong one and a rate-limit-free probe of the salt route.
      clock.advance(STEP_MS);
      const second = await login(app, f, first.totpSecret, clock, o);
      expect(second.status).toBe(200);
      keep(fromBase64Url(second.body.token));
      keepText(second.body.token);
      expect((await login(app, f, first.totpSecret, clock, { ...o, authKey: randomBytes(32) })).status).toBe(401);
      expect((await client.post('/v1/auth/salt', { username: f.username }, undefined, o)).status).toBe(200);

      // Change the password, upload a backup.
      clock.advance(STEP_MS);
      const newSalt = randomBytes(16);
      const newAuthKey = derivePasswordAuthKey('a different password', newSalt);
      keep(newSalt, newAuthKey);
      keepText('a different password');
      expect((await client.put('/v1/password', { currentAuthKey: b(f.authKey), newSalt: b(newSalt), newAuthKey: b(newAuthKey) }, first.token, o)).status).toBe(204);
      const uploaded = backupWire(f, randomBytes(64));
      keepText(uploaded);
      expect((await client.put('/v1/backup', { backup: uploaded, baseVersion: 1 }, first.token, o)).status).toBe(200);

      // Requests whose URL, query and headers carry the name and the token.
      const probe = await app.inject({
        method: 'GET',
        url: `/v1/devices?name=loglife_alice&ip=${IP}`,
        headers: { authorization: `Bearer ${first.token}`, 'x-forwarded-for': IP, 'user-agent': 'loglife_alice' },
        remoteAddress: IP,
      });
      expect(probe.statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: `/v1/loglife_alice/${IP}`, remoteAddress: IP })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/v1/%zz/loglife_alice`, remoteAddress: IP })).statusCode).toBe(400);

      // Reset through the recovery code.
      clock.advance(STEP_MS);
      const recovered = await recoverAccount(app, clock, f, { salt: newSalt, authKey: newAuthKey }, o);
      keep(fromBase64Url(recovered.token), base32Bytes(recovered.totpSecret));
      keepText(recovered.token, recovered.totpSecret, recovered.started.totp.otpauthUri, recovered.finish.backup);

      // Delete the account.
      clock.advance(STEP_MS);
      const deleted = await client.del(
        '/v1/account',
        { authKey: b(newAuthKey), code: totpCode(recovered.totpSecret, clock.now()) },
        recovered.token,
        o,
      );
      expect(deleted.status).toBe(204);

      // Every line is one JSON object with only the fixed fields.
      expect(log.lines.length).toBeGreaterThan(10);
      for (const line of log.lines) {
        const entry = JSON.parse(line) as Record<string, unknown>;
        for (const key of Object.keys(entry)) {
          expect(['level', 'time', 'requestId', 'method', 'route', 'status', 'latency', 'msg', 'code'], line).toContain(key);
        }
      }

      const text = log.text();
      expect(secrets.length).toBeGreaterThan(40);
      for (const needle of secrets) {
        expect(needle.length, 'a needle this short would match by chance').toBeGreaterThanOrEqual(12);
        expect(text.includes(needle), `log contains ${needle.slice(0, 6)}...`).toBe(false);
      }
      const lower = text.toLowerCase();
      for (const needle of ['loglife_alice', 'loglife', IP, '198.51.100', 'bearer', 'authorization', 'x-forwarded-for']) {
        expect(lower.includes(needle), `log contains ${needle}`).toBe(false);
      }
    });

    it('keeps names, addresses, tokens and envelope bytes of the relay flow out of the log', async () => {
      const log = logSink();
      const { app, clock } = await make({ ...generous(), trustProxy: 1 }, log.stream);
      const alice = fx('RelayLog_Alice');
      const bob = fx('RelayLog_Bob');
      const o = { ip: IP };
      const client = http(app);
      const secrets: string[] = [];
      const keep = (...bytes: Uint8Array[]) => {
        for (const x of bytes) secrets.push(...encodings(x));
      };

      const a = await signUp(app, clock, alice, o);
      const bo = await signUp(app, clock, bob, o);
      clock.advance(STEP_MS);
      const second = await login(app, bob, bo.totpSecret, clock, o);
      expect(second.status).toBe(200);
      const tokens = [a.token, bo.token, second.body.token as string];
      for (const t of tokens) keep(fromBase64Url(t));
      secrets.push(...tokens);
      const deviceListed = await client.put('/v1/device-list', signedListWire(bob, 2, [1, 2]), bo.token, o);
      expect(deviceListed.status).toBe(200);
      const keys2 = await client.put('/v1/keys', { signedPreKey: signedPreKeyWire(bob, 2), oneTimePreKeys: oneTimePreKeysWire(1, 3) }, second.body.token, o);
      expect(keys2.status).toBe(200);

      // Both of Bob's devices listen, from the address under test (through the trusted proxy header).
      const accountId: string = (await db.pool.query(`SELECT id FROM accounts WHERE username = 'relaylog_bob'`)).rows[0].id;
      const s1 = await openSocket(app, { token: bo.token, forwardedFor: IP });
      const s2 = await openSocket(app, { token: second.body.token, forwardedFor: IP });
      for (const s of [s1, s2]) await s.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));

      // Fetch the bundle (the spelling differs from the stored name), send, receive, acknowledge.
      const bundle = await client.get('/v1/bundles/RelayLog_Bob', undefined, a.token, o);
      expect(bundle.status).toBe(200);
      expect(bundle.body.devices).toHaveLength(2);
      keep(fromBase64Url(bundle.body.identityKey), fromBase64Url(bundle.body.deviceList.signature));
      for (const d of bundle.body.devices) {
        keep(fromBase64Url(d.signedPreKey.publicKey), fromBase64Url(d.signedPreKey.signature));
        if (d.oneTimePreKey !== undefined) keep(fromBase64Url(d.oneTimePreKey.publicKey));
      }
      const stale = await client.post('/v1/messages/RelayLog_Bob', { deviceListVersion: 1, messages: [] }, a.token, o);
      expect(stale.status).toBe(409);
      const bodies = [randomBytes(120), randomBytes(130)];
      keep(...bodies);
      const sent = await client.post(
        '/v1/messages/RelayLog_Bob',
        { deviceListVersion: 2, messages: bodies.map((x, i) => ({ deviceId: i + 1, envelope: b(x) })) },
        a.token,
        o,
      );
      expect(sent.status).toBe(204);
      for (const s of [s1, s2]) await s.waitFor((x) => x.envelopes().length === 1);
      expect(s1.envelopes()[0]!.envelope).toBe(b(bodies[0]!));
      for (const s of [s1, s2]) s.send(JSON.stringify({ type: 'ack', ids: s.envelopes().map((f) => f.id) }));
      await waitFor(async () => Number(await queueDepth(db.pool, accountId, 1)) + Number(await queueDepth(db.pool, accountId, 2)) === 0, 5000, 'acks');

      // Failures: an unknown name, a bad name, a wrong token over the socket, a garbage frame, and a
      // device removal that closes a live socket.
      expect((await client.get('/v1/bundles/RelayLog_Nobody', undefined, a.token, o)).status).toBe(404);
      expect((await client.post('/v1/messages/RelayLog_Nobody!', { deviceListVersion: 1, messages: [] }, a.token, o)).status).toBe(404);
      const fakeToken = b(randomBytes(32));
      secrets.push(fakeToken);
      const bad = await openSocket(app, { token: fakeToken, forwardedFor: IP });
      await bad.waitForClose();
      const odd = await openSocket(app, { forwardedFor: IP });
      await odd.opened;
      odd.send('{"type":"relaylog_bob"}');
      await odd.waitForClose();
      expect((await client.del('/v1/devices/2', undefined, bo.token, o)).status).toBe(204);
      expect((await s2.waitForClose()).code).toBe(WS_CLOSE.revoked);
      await s1.close();
      await app.close();

      const text = log.text();
      expect(secrets.length).toBeGreaterThan(30);
      for (const needle of secrets) {
        expect(needle.length, 'a needle this short would match by chance').toBeGreaterThanOrEqual(12);
        expect(text.includes(needle), `log contains ${needle.slice(0, 6)}...`).toBe(false);
      }
      const lower = text.toLowerCase();
      for (const needle of ['relaylog', IP, '198.51.100', 'bearer', 'authorization', 'x-forwarded-for']) {
        expect(lower.includes(needle), `log contains ${needle}`).toBe(false);
      }
      // Every request line still names only the fixed fields.
      const lines = log.lines.filter((l) => l !== '' && !l.includes('Server listening'));
      expect(lines.length).toBeGreaterThan(10);
      for (const line of lines) {
        for (const key of Object.keys(JSON.parse(line) as object)) {
          expect(['level', 'time', 'requestId', 'method', 'route', 'status', 'latency', 'msg', 'code'], line).toContain(key);
        }
      }
    });

    it('keeps the forwarded address out of the log when the proxy header is trusted', async () => {
      const log = logSink();
      const { app } = await make({ ...generous(), trustProxy: 1 }, log.stream);
      const f = fx('proxied_user');
      const headers = { 'x-forwarded-for': IP, authorization: 'Bearer nope' };
      const got = await app.inject({ method: 'GET', url: '/v1/signup/challenge', headers, remoteAddress: '10.9.8.7' });
      expect(got.statusCode).toBe(200);
      const salt = await app.inject({
        method: 'POST', url: '/v1/auth/salt', headers: { ...headers, 'content-type': JSON_TYPE },
        payload: JSON.stringify({ username: f.username }), remoteAddress: '10.9.8.7',
      });
      expect(salt.statusCode).toBe(200);
      const bad = await app.inject({
        method: 'POST', url: '/v1/login', headers: { ...headers, 'content-type': JSON_TYPE },
        payload: JSON.stringify({ username: f.username, authKey: b(f.authKey), code: '000000' }), remoteAddress: '10.9.8.7',
      });
      expect(bad.statusCode).toBe(401);
      const lower = log.text().toLowerCase();
      for (const needle of [IP, '198.51.100', '10.9.8.7', 'proxied_user', 'nope']) {
        expect(lower.includes(needle), needle).toBe(false);
      }
    });
  });

  describe('production wiring', () => {
    it('starts as `pnpm start` does, serves requests and stops on SIGTERM', async () => {
      const port = await freePort();
      const child = spawn(`${SERVER_DIR}node_modules/.bin/tsx`, ['src/main.ts'], {
        cwd: SERVER_DIR,
        env: {
          PATH: process.env['PATH'] ?? '',
          DATABASE_URL: db.url,
          ORBIT_MASTER_KEY: b(randomBytes(32)),
          ORBIT_BLOB_DIR: mkdtempSync(join(tmpdir(), 'orbit-blobs-')),
          PORT: String(port),
          ORBIT_HASH_WORKERS: '1',
        },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.stderr.on('data', (d) => (out += String(d)));
      const exited = once(child, 'exit');
      try {
        // Ready when the server logs that it listens; it dies at once on a startup error.
        for (let i = 0; i < 600 && !out.includes('listening on port') && child.exitCode === null; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(out).toContain(`listening on port ${port}`);
        const health = await fetch(`http://127.0.0.1:${port}/v1/health`);
        expect([health.status, await health.json()]).toEqual([200, { ok: true }]);
        const challenge = await fetch(`http://127.0.0.1:${port}/v1/signup/challenge`);
        expect(challenge.status).toBe(200);
        // A route that hashes goes through the real worker pool.
        const login = await fetch(`http://127.0.0.1:${port}/v1/login`, {
          method: 'POST',
          headers: { 'content-type': JSON_TYPE },
          body: JSON.stringify({ username: 'nobody_here', authKey: b(randomBytes(32)), code: '000000' }),
        });
        expect([login.status, await login.json()]).toEqual([401, { error: 'invalid_credentials' }]);
        // A recovery attempt reaches the code that holds a module-level constant.
        const recovery = await fetch(`http://127.0.0.1:${port}/v1/recovery/start`, {
          method: 'POST',
          headers: { 'content-type': JSON_TYPE },
          body: JSON.stringify({ username: 'nobody_here', recoveryAuthKey: b(randomBytes(32)) }),
        });
        expect(recovery.status).toBe(401);
      } finally {
        child.kill('SIGTERM');
        const [code] = await exited;
        expect(code, out).toBe(0);
      }
      // Logs are request lines only.
      expect(out).not.toContain('nobody_here');
    });

    it('signs up and logs in through the real worker pool', async () => {
      const hasher = createPoolHasher({ workers: 2, queueMax: 8 });
      pools.push(hasher);
      const clock = new FakeClock();
      const app = await buildApp({
        config: testConfig(),
        pool: db.pool,
        hasher,
        now: () => clock.now(),
        logStream: quiet(),
      });
      apps.push(app);
      const f = fx('pool_user');
      const joined = await signUp(app, clock, f);
      expect(joined.deviceId).toBe(1);
      clock.advance(STEP_MS);
      const again = await login(app, f, joined.totpSecret, clock);
      expect(again.status).toBe(200);
      expect(again.body.deviceId).toBe(2);
      clock.advance(STEP_MS);
      const wrong = await login(app, f, joined.totpSecret, clock, { authKey: randomBytes(32) });
      expect(wrong.status).toBe(401);
      expect(wrong.body).toEqual({ error: 'invalid_credentials' });
      // Four logins at once exceed the two workers; the rest wait in the queue and all finish.
      clock.advance(STEP_MS);
      const burst = await Promise.all(
        [1, 2, 3, 4].map((i) => http(app).post('/v1/login', { username: f.username, authKey: b(randomBytes(32)), code: '000000' }, undefined, { ip: `192.0.2.${i}` })),
      );
      expect(burst.map((r) => r.status)).toEqual([401, 401, 401, 401]);
    });
  });
});

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function fromBase32(text: string): Uint8Array {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of text) {
    buffer = (buffer << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}
