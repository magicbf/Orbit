import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { generateIdentityKeyPair, toBase64Url } from '@orbit/crypto';
import { Api } from '../src/api';
import { OrbitError } from '../src/errors';
import { keys, loadAccount } from '../src/state';
import type { TransportResponse } from '../src/types';
import type { ControlledTransport } from './helpers/controlled-transport';
import { createWorld, type TestClient, type World } from './helpers/world';

/**
 * A hostile server (plan 04, task 15): the reply of one endpoint is replaced by garbage while the request itself
 * reaches the real server. Each endpoint is reached through the public `OrbitClient` API:
 *
 * | endpoint         | reached by                                   |
 * |------------------|----------------------------------------------|
 * | `challenge`      | `account.signUpBegin`                        |
 * | `createAccount`  | `account.signUpBegin`                        |
 * | `confirmAccount` | `account.signUpConfirm`                      |
 * | `salt`           | `account.login`                              |
 * | `login`          | `account.login`                              |
 * | `devices`        | `devices.list`                               |
 * | `putDeviceList`  | `devices.publishList`                        |
 * | `keyCount`       | `start` (prekey upkeep)                      |
 * | `bundle`         | `send` (the outbox fetches it; no call rejects) |
 * | `send`           | `send` (the outbox POSTs; no call rejects)    |
 */

const WAIT = { timeout: 15_000, interval: 20 };
const MIB = 1024 * 1024;

let world: World;
const started: TestClient[] = [];

beforeAll(async () => {
  const base = testConfig();
  const unlimited = 1_000_000;
  world = await createWorld({
    limits: {
      signupPerHour: unlimited,
      failuresPerUsernamePerHour: unlimited,
      failuresPerIpPerHour: unlimited,
      saltPerIpPerMinute: unlimited,
      bundlesPerAccountPerHour: unlimited,
      bundleTargetsPerAccountPerHour: unlimited,
      bundlesPerIpPerHour: unlimited,
      sendsPerAccountPerMinute: unlimited,
      sendRecipientsPerAccountPerHour: unlimited,
      sendTargetsPerAccountPerDay: unlimited,
      linkPerAccountPerHour: unlimited,
      deliveryTokenPerAccountPerHour: unlimited,
      sealedSendsPerIpPerHour: unlimited,
      sealedBundlesPerIpPerHour: unlimited,
      sealedSendsPerRecipientPerHour: unlimited,
      blobUploadsPerAccountPerHour: unlimited,
      blobBytesPerAccountPerDay: unlimited,
      blobDownloadsPerIpPerHour: unlimited,
    },
    ws: base.ws,
  });
});

afterEach(async () => {
  for (const c of started.splice(0)) {
    await c.client.stop();
    expect(c.clock.pendingTimers()).toBe(0);
  }
});

afterAll(async () => {
  await world.close();
});

/** Every field of an object reply with a value of another JSON type. */
function wrongTypes(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { error: 7, ok: 'yes' };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    out[k] =
      typeof v === 'string' ? 7 : typeof v === 'number' ? String(v) : Array.isArray(v) ? { length: v.length } : v === null ? 0 : typeof v === 'object' ? 'x' : null;
  }
  return out;
}

const REPLIES: [string, (real: TransportResponse) => TransportResponse][] = [
  ['null', () => ({ status: 200, body: null })],
  ['[]', () => ({ status: 200, body: [] })],
  ['{}', () => ({ status: 200, body: {} })],
  ["'x'", () => ({ status: 200, body: 'x' })],
  ['a 2 MiB string', () => ({ status: 200, body: 'x'.repeat(2 * MIB) })],
  ['wrong field types', (real) => ({ status: 200, body: wrongTypes(real.body) })],
];

type Match = (r: { method: string; path: string }) => boolean;
const route = (method: string, path: string): Match => (r) => r.method === method && r.path === path;
const isChallenge = route('GET', '/v1/signup/challenge');
const isCreate = route('POST', '/v1/accounts');
const isConfirm = route('POST', '/v1/accounts/confirm');
const isSalt = route('POST', '/v1/auth/salt');
const isLogin = route('POST', '/v1/login');
const isDevices = route('GET', '/v1/devices');
const isPutList = route('PUT', '/v1/device-list');
const isLinkRequests = route('GET', '/v1/link/requests');
const isKeyCount = route('GET', '/v1/keys/count');
const isBundle = (of: string): Match => route('GET', `/v1/bundles/${of}`);
const isPost = (to: string): Match => route('POST', `/v1/messages/${to}`);

/** Replaces the next reply of `match` with `rewrite`, and checks afterwards that the request was made. */
function hostile(t: ControlledTransport, match: Match, rewrite: (real: TransportResponse) => TransportResponse): () => void {
  const before = t.log.filter(match).length;
  t.onRequest(match, rewrite);
  return () => expect(t.log.filter(match).length).toBe(before + 1);
}

/** The call rejects with an `OrbitError` of `code`, and with nothing else. */
async function rejectsWith(p: Promise<unknown>, code: string, label: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err, label).toBeInstanceOf(OrbitError);
  expect((err as OrbitError).code, label).toBe(code);
  expect((err as OrbitError).message, label).toBe(code);
}

/** Holds the next request matching `match` until `release()`; `reached` resolves when it arrives. */
function hold(t: ControlledTransport, match: Match): { reached: Promise<void>; release: () => void } {
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const inner = t.request.bind(t);
  let used = false;
  t.request = async (req) => {
    if (!used && match(req)) {
      used = true;
      reach();
      await gate;
      t.request = inner;
    }
    return inner(req);
  };
  return { reached, release };
}

async function signedUp(name: string): Promise<TestClient> {
  const c = world.newClient(name);
  await world.signUp(c);
  return c;
}

async function startClient(c: TestClient): Promise<void> {
  started.push(c);
  await c.client.start();
}

let names = 0;
const freshName = (): string => `h${(names += 1)}_${Math.random().toString(36).slice(2, 10)}`;

/** The keys whose values differ between two snapshots (added and removed keys included). */
function changed(a: Record<string, string>, b: Record<string, string>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
}

describe('hostile server', () => {
  it('challenge (signUpBegin)', async () => {
    const c = world.newClient('hc');
    for (const [label, rewrite] of REPLIES) {
      const username = freshName();
      const before = await c.store.snapshot();
      const made = hostile(c.transport, isChallenge, rewrite);
      await rejectsWith(c.client.account.signUpBegin({ username, password: c.password }), 'bad_response', label);
      made();
      expect(await c.store.snapshot(), label).toEqual(before);
      await c.client.account.signUpBegin({ username, password: c.password });
      expect(await c.client.account.status()).toEqual({ state: 'pending_signup' });
    }
  });

  it('createAccount (signUpBegin)', async () => {
    const c = world.newClient('hca');
    for (const [label, rewrite] of REPLIES) {
      const before = await c.store.snapshot();
      const made = hostile(c.transport, isCreate, rewrite);
      await rejectsWith(c.client.account.signUpBegin({ username: freshName(), password: c.password }), 'bad_response', label);
      made();
      expect(await c.store.snapshot(), label).toEqual(before);
      // The server created that name already (the request reached it); a new name signs up.
      await c.client.account.signUpBegin({ username: freshName(), password: c.password });
      expect(await c.client.account.status()).toEqual({ state: 'pending_signup' });
    }
  });

  it('confirmAccount (signUpConfirm; the recovery is login with the pending identity)', async () => {
    for (const [label, rewrite] of REPLIES) {
      const c = world.newClient('hcf');
      const { totp } = await c.client.account.signUpBegin({ username: c.username, password: c.password });
      const before = await c.store.snapshot();
      const made = hostile(c.transport, isConfirm, rewrite);
      await rejectsWith(c.client.account.signUpConfirm({ password: c.password, code: world.nextTotp(totp.secret) }), 'bad_response', label);
      made();
      expect(await c.store.snapshot(), label).toEqual(before);
      await c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(totp.secret) });
      expect(await c.client.account.status(), label).toMatchObject({ state: 'signed_in', username: c.username });
    }
  });

  it('salt and login (login)', async () => {
    const c = await signedUp('hl');
    await c.client.account.logout();
    for (const [endpoint, match] of [
      ['salt', isSalt],
      ['login', isLogin],
    ] as const) {
      for (const [reply, rewrite] of REPLIES) {
        const label = `${endpoint}: ${reply}`;
        const before = await c.store.snapshot();
        const made = hostile(c.transport, match, rewrite);
        await rejectsWith(
          c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(c.totpSecret!) }),
          'bad_response',
          label,
        );
        made();
        expect(await c.store.snapshot(), label).toEqual(before);
        await c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(c.totpSecret!) });
        expect((await c.client.account.status()).state, label).toBe('signed_in');
        await c.client.account.logout();
      }
    }
  });

  it('devices (devices.list) and putDeviceList (devices.publishList)', async () => {
    const c = await signedUp('hd');
    const own = (await loadAccount(c.store))!.deviceId!;
    for (const [reply, rewrite] of REPLIES) {
      const label = `devices: ${reply}`;
      const before = await c.store.snapshot();
      const made = hostile(c.transport, isDevices, rewrite);
      await rejectsWith(c.client.devices.list(), 'bad_response', label);
      made();
      expect(await c.store.snapshot(), label).toEqual(before);
      expect((await c.client.devices.list()).devices, label).toEqual([expect.objectContaining({ id: own, self: true })]);
    }
    for (const [reply, rewrite] of REPLIES) {
      const label = `putDeviceList: ${reply}`;
      const before = await c.store.snapshot();
      const version = (await c.client.devices.list()).list!.version;
      const made = hostile(c.transport, isPutList, rewrite);
      await rejectsWith(c.client.devices.publishList([own]), 'bad_response', label);
      made();
      expect(await c.store.snapshot(), label).toEqual(before);
      // The server took that list (the request reached it); the next publish goes on from there.
      await c.client.devices.publishList([own]);
      expect((await c.client.devices.list()).list, label).toEqual({ version: version + 2, deviceIds: [own] });
    }
  });

  it('keyCount (start: prekey upkeep)', async () => {
    const c = await signedUp('hk');
    for (const [label, rewrite] of REPLIES) {
      const before = await c.store.snapshot();
      const made = hostile(c.transport, isKeyCount, rewrite);
      await rejectsWith(c.client.start(), 'bad_response', label);
      made();
      expect(await c.store.snapshot(), label).toEqual(before);
      expect(c.clock.pendingTimers(), label).toBe(0);
      await startClient(c);
      await c.client.stop();
      started.splice(started.indexOf(c), 1);
      expect(c.clock.pendingTimers(), label).toBe(0);
    }
  });

  it('bundle and send (send: the message stays queued, the garbage never reaches the store)', { timeout: 120_000 }, async () => {
    const a = await signedUp('hs');
    await startClient(a);
    const sendTo = await signedUp('hr');
    for (const [endpoint, reply, rewrite] of [
      ...REPLIES.map(([r, w]) => ['bundle', r, w] as const),
      ...REPLIES.map(([r, w]) => ['send', r, w] as const),
    ]) {
      const label = `${endpoint}: ${reply}`;
      // A bundle is fetched only for a new contact: each bundle case writes to another account.
      const to = endpoint === 'bundle' ? await signedUp('hb') : sendTo;
      const match = endpoint === 'bundle' ? isBundle(to.username) : isPost(to.username);
      const made = hostile(a.transport, match, rewrite);
      const gate = hold(a.transport, match);
      const { id } = await a.client.send(to.username, `hostile ${label}`);
      await gate.reached;
      const before = await a.store.snapshot();
      gate.release();
      await expect.poll(async () => (await a.client.messages(to.username)).at(-1)?.reason, { ...WAIT, message: label }).toBe('server');
      made();
      const after = await a.store.snapshot();
      const message = (await a.client.messages(to.username)).at(-1)!;
      expect(message, label).toMatchObject({ id, status: 'queued', reason: 'server' });
      // Only the retry bookkeeping of this message changed: no contact, session or key from the garbage.
      const [outboxKey] = Object.keys(after).filter((k) => k.startsWith(keys.outboxPrefix));
      expect(changed(before, after), label).toEqual([`message/${to.username}/${message.cursor}`, outboxKey].sort());
      const legs = (x: Record<string, string>) => (JSON.parse(x[outboxKey!]!) as { legs: unknown }).legs;
      expect(legs(after), label).toEqual(legs(before));

      // The retry timer: the next, normal attempt delivers.
      await a.clock.advance(5_000);
      await expect.poll(async () => (await a.client.messages(to.username)).at(-1)?.status, { ...WAIT, message: label }).toBe('sent');
      await expect.poll(async () => (await a.store.list(keys.outboxPrefix)).length, { ...WAIT, message: label }).toBe(0);
    }
  });
});

describe('hostile server: approving a link', () => {
  it('a swapped public key, a garbage request and malformed replies', async () => {
    const approver = await signedUp('ha');
    const c = world.newClient();
    c.username = approver.username;
    c.password = approver.password;
    await c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(approver.totpSecret!) });
    const { code } = await c.client.link.request();
    const own = (await c.client.account.status()).deviceId!;
    type Req = { deviceId: number; publicKey: string; mac: string; createdAt: number };
    const rewriteRequests = (f: (rs: Req[]) => Req[]) => (real: TransportResponse): TransportResponse => ({
      ...real,
      body: { requests: f((real.body as { requests: Req[] }).requests) },
    });
    const posted = (): number => approver.transport.log.filter(route('PUT', `/v1/link/requests/${own}/bundle`)).length;

    // The server swaps in its own key and keeps the mac.
    const attacker = toBase64Url(generateIdentityKeyPair().signing.publicKey);
    let before = await approver.store.snapshot();
    let made = hostile(approver.transport, isLinkRequests, rewriteRequests((rs) => rs.map((r) => ({ ...r, publicKey: attacker }))));
    await rejectsWith(approver.client.devices.approveLink(code), 'link_not_found', 'swapped key');
    made();
    expect(posted()).toBe(0);
    expect(await approver.store.snapshot()).toEqual(before);

    // An extra request with a garbage mac is ignored; the real one still matches.
    const junk: Req = { deviceId: own + 50, publicKey: attacker, mac: toBase64Url(new Uint8Array(32).fill(7)), createdAt: 1 };
    made = hostile(approver.transport, isLinkRequests, rewriteRequests((rs) => [junk, ...rs]));
    expect(await approver.client.devices.approveLink(code)).toEqual({ deviceId: own });
    made();
    expect(posted()).toBe(1);

    // The same request twice: ambiguous, so refused.
    before = await approver.store.snapshot();
    made = hostile(approver.transport, isLinkRequests, rewriteRequests((rs) => [...rs, ...rs]));
    await rejectsWith(approver.client.devices.approveLink(code), 'link_not_found', 'duplicate request');
    made();
    expect(posted()).toBe(1);
    expect(await approver.store.snapshot()).toEqual(before);

    // Malformed replies.
    for (const [reply, rewrite] of REPLIES) {
      before = await approver.store.snapshot();
      made = hostile(approver.transport, isLinkRequests, rewrite);
      await rejectsWith(approver.client.devices.approveLink(code), 'bad_response', `linkRequests: ${reply}`);
      made();
      expect(await approver.store.snapshot(), reply).toEqual(before);
    }
    expect(posted()).toBe(1);
  });
});

describe('hostile server: plan 06 api calls', () => {
  const b = (n: number, len = 32): string => toBase64Url(new Uint8Array(len).fill(n));
  const totp = { secret: 'S', otpauthUri: 'otpauth://x' };
  const calls: [string, (api: Api) => Promise<unknown>, unknown][] = [
    ['getBackup', (a) => a.getBackup(), { backup: b(1), version: 2 }],
    ['putBackup', (a) => a.putBackup(new Uint8Array(4), 1), { version: 2 }],
    ['putRecovery', (a) => a.putRecovery({ currentAuthKey: b(1), newRecoveryAuthKey: b(2), backup: b(3), baseVersion: 1 }), { version: 2 }],
    [
      'recoveryStart',
      (a) => a.recoveryStart({ username: 'x', recoveryAuthKey: b(1) }),
      { totp, backup: b(1), backupVersion: 1, deviceListVersion: 1, nextDeviceId: 2 },
    ],
    ['recoveryFinish', (a) => a.recoveryFinish({} as never), { token: b(1), deviceId: 2 }],
    ['linkRequests', (a) => a.linkRequests(), { requests: [{ deviceId: 2, publicKey: b(1), mac: b(2), createdAt: 5 }] }],
    ['linkBundle', (a) => a.linkBundle(), { bundle: b(1, 40) }],
  ];

  function api(respond: () => TransportResponse): Api {
    return new Api(
      {
        request: async () => respond(),
        connect: () => {
          throw new Error('unused');
        },
      },
      async () => 'tok',
      () => {},
    );
  }

  /** A reply with one field replaced. */
  function mutate(good: unknown, field: string, value: unknown): unknown {
    const o = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
    if (field === 'requests.0.mac') (o['requests'] as Record<string, unknown>[])[0]!['mac'] = value;
    else if (field === 'requests.0.publicKey') (o['requests'] as Record<string, unknown>[])[0]!['publicKey'] = value;
    else o[field] = value;
    return o;
  }

  it('accepts the well-formed reply', async () => {
    for (const [name, call, good] of calls) await expect(call(api(() => ({ status: 200, body: good }))), name).resolves.toBeDefined();
  });

  it('rejects wrong field types, wrong lengths and garbage', async () => {
    const bad: Record<string, [string, unknown][]> = {
      getBackup: [['backup', 7], ['version', '2'], ['version', -1], ['backup', 'a b']],
      putBackup: [['version', '2'], ['version', 1.5]],
      putRecovery: [['version', null]],
      recoveryStart: [['backup', 7], ['nextDeviceId', '2'], ['nextDeviceId', 2 ** 32], ['totp', 'x'], ['backupVersion', -1]],
      recoveryFinish: [['token', b(1, 31)], ['deviceId', '2']],
      linkRequests: [['requests', {}], ['requests.0.publicKey', b(1, 31)], ['requests.0.mac', b(1, 33)], ['requests.0.mac', 5]],
      linkBundle: [['bundle', 7], ['bundle', ''], ['bundle', 'a b']],
    };
    for (const [name, call, good] of calls) {
      for (const [field, value] of bad[name]!) {
        await rejectsWith(call(api(() => ({ status: 200, body: mutate(good, field, value) }))), 'bad_response', `${name} ${field}`);
      }
      for (const body of [null, [], 'x', {}]) {
        await rejectsWith(call(api(() => ({ status: 200, body }))), 'bad_response', `${name} ${JSON.stringify(body)}`);
      }
      await rejectsWith(call(api(() => ({ status: 500, body: { error: 'nonsense' } }))), 'bad_response', `${name} garbage status`);
    }
  });

  it('bounds the replies: a backup over maxBackupBytes, more than maxOpenLinkRequests link requests', async () => {
    const big = toBase64Url(new Uint8Array(4 * MIB + 1));
    const ok = toBase64Url(new Uint8Array(4 * MIB));
    await expect(api(() => ({ status: 200, body: { backup: ok, version: 1 } })).getBackup()).resolves.toBeDefined();
    await rejectsWith(api(() => ({ status: 200, body: { backup: big, version: 1 } })).getBackup(), 'bad_response', 'getBackup over the limit');
    const start = { totp, backup: big, backupVersion: 1, deviceListVersion: 1, nextDeviceId: 2 };
    await rejectsWith(api(() => ({ status: 200, body: start })).recoveryStart({ username: 'x', recoveryAuthKey: b(1) }), 'bad_response', 'recoveryStart over the limit');
    const req = (i: number) => ({ deviceId: i, publicKey: b(1), mac: b(2), createdAt: 5 });
    const five = Array.from({ length: 5 }, (_, i) => req(i + 2));
    await expect(api(() => ({ status: 200, body: { requests: five } })).linkRequests()).resolves.toBeDefined();
    await rejectsWith(api(() => ({ status: 200, body: { requests: [...five, req(7)] } })).linkRequests(), 'bad_response', 'linkRequests over the limit');
  });

  it('postLinkRequest and putLinkBundle reject a garbage error status', async () => {
    const garbage = (): TransportResponse => ({ status: 418, body: 'teapot' });
    await rejectsWith(api(garbage).postLinkRequest({ publicKey: b(1), mac: b(2) }), 'bad_response', 'postLinkRequest');
    await rejectsWith(api(garbage).putLinkBundle(2, new Uint8Array(3)), 'bad_response', 'putLinkBundle');
  });

  it('linkBundle answers null for 404, putLinkBundle link_not_found', async () => {
    const notFound = (): TransportResponse => ({ status: 404, body: { error: 'not_found' } });
    expect(await api(notFound).linkBundle()).toBeNull();
    await rejectsWith(api(notFound).putLinkBundle(2, new Uint8Array(3)), 'link_not_found', 'putLinkBundle');
  });
});

describe('hostile server: plan 07 identity and sealed bundle replies', () => {
  const b = (n: number, len = 32): string => toBase64Url(new Uint8Array(len).fill(n));
  const list = { username: 'bob', version: 3, deviceIds: [1, 2], signature: b(7, 64) };
  const good = { identityKey: b(3), deviceList: list };
  const mk = (body: unknown): Api =>
    new Api(
      { request: async () => ({ status: 200, body }), connect: () => { throw new Error('unused'); } },
      async () => 'tok',
      () => {},
    );
  const token = new Uint8Array(16).fill(1);

  it('accepts the well-formed reply', async () => {
    await expect(mk(good).identity('bob')).resolves.toEqual(good);
  });

  it('rejects wrong key length, a list for another name, extra fields and garbage', async () => {
    const bads: [string, unknown][] = [
      ['short key', { ...good, identityKey: b(3, 31) }],
      ['long key', { ...good, identityKey: b(3, 33) }],
      ['key not a string', { ...good, identityKey: 7 }],
      ['list for another name', { ...good, deviceList: { ...list, username: 'mallory' } }],
      ['extra field', { ...good, extra: 1 }],
      ['extra list field', { ...good, deviceList: { ...list, extra: 1 } }],
      ['no list', { identityKey: b(3) }],
      ['null list', { ...good, deviceList: null }],
      ['bad list signature', { ...good, deviceList: { ...list, signature: 'a b' } }],
      ['bad device id', { ...good, deviceList: { ...list, deviceIds: [-1] } }],
      ['null', null],
      ['array', []],
      ['string', 'x'],
      ['empty', {}],
    ];
    for (const [label, body] of bads) await rejectsWith(mk(body).identity('bob'), 'bad_response', label);
  });

  it('a garbage error status is bad_response', async () => {
    const api = new Api(
      { request: async () => ({ status: 500, body: { error: 'nonsense' } }), connect: () => { throw new Error('unused'); } },
      async () => 'tok',
      () => {},
    );
    await rejectsWith(api.identity('bob'), 'bad_response', 'identity');
    await rejectsWith(api.sealedBundle('bob', token), 'bad_response', 'sealedBundle');
    await rejectsWith(api.putDeliveryToken(token), 'bad_response', 'putDeliveryToken');
  });

  it('a sealed bundle reply is validated like a bundle', async () => {
    await rejectsWith(mk({ identityKey: b(3), deviceList: list, devices: 'x' }).sealedBundle('bob', token), 'bad_response', 'devices');
    await rejectsWith(mk(null).sealedBundle('bob', token), 'bad_response', 'null');
  });
});
