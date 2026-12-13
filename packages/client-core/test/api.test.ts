import { toBase64Url } from '@orbit/crypto';
import { describe, expect, it } from 'vitest';
import { Api, type SendOutcome } from '../src/api';
import { OrbitError } from '../src/errors';
import type { Transport, TransportRequest, TransportResponse } from '../src/types';

const b64 = (n: number, len = 32): string => toBase64Url(new Uint8Array(len).fill(n));

interface Fake {
  transport: Transport;
  calls: TransportRequest[];
  unauthorized: number;
  api: Api;
}

function make(
  respond: (req: TransportRequest) => TransportResponse | Promise<TransportResponse>,
  token: string | null = 'tok',
): Fake {
  const calls: TransportRequest[] = [];
  const transport: Transport = {
    async request(req) {
      calls.push(req);
      return respond(req);
    },
    connect() {
      throw new Error('unused');
    },
  };
  const f: Fake = { transport, calls, unauthorized: 0, api: undefined as unknown as Api };
  f.api = new Api(
    transport,
    async () => token,
    () => {
      f.unauthorized++;
    },
  );
  return f;
}

const ok = (body: unknown): TransportResponse => ({ status: 200, body });
const err = (status: number, code: string, retryAfterSeconds?: number): TransportResponse =>
  retryAfterSeconds === undefined
    ? { status, body: { error: code } }
    : { status, body: { error: code }, retryAfterSeconds };

const list = { username: 'bob', version: 3, deviceIds: [1, 2], signature: b64(7, 64) };
const spk = { id: 1, publicKey: b64(1), signature: b64(2, 64) };
const bundleBody = {
  identityKey: b64(3),
  deviceList: list,
  devices: [
    { deviceId: 1, signedPreKey: spk, oneTimePreKey: { id: 5, publicKey: b64(4) } },
    { deviceId: 2, signedPreKey: spk },
  ],
};
const devicesBody = { devices: [{ id: 1, createdAt: 10 }], deviceList: list, deviceListVersion: 3 };
const session = { token: b64(5), deviceId: 1 };
const challengeBody = { challenge: 'abc', difficultyBits: 12, expiresAt: 99 };
const totpBody = { totp: { secret: 'SECRET', otpauthUri: 'otpauth://x' } };

const confirmReq = {
  username: 'alice',
  authKey: b64(1),
  code: '123456',
  signedPreKey: spk,
  oneTimePreKeys: [],
  signedDeviceList: list,
  backup: 'b',
};

describe('typed calls: valid responses', () => {
  it('challenge', async () => {
    const f = make(() => ok(challengeBody));
    expect(await f.api.challenge()).toEqual(challengeBody);
    expect(f.calls[0]).toMatchObject({ method: 'GET', path: '/v1/signup/challenge' });
  });

  it('createAccount', async () => {
    const f = make(() => ok(totpBody));
    const req = {
      username: 'alice',
      salt: b64(1, 16),
      authKey: b64(1),
      recoveryAuthKey: b64(2),
      identityKey: b64(3),
      pow: { challenge: 'c', nonce: 4 },
    };
    expect(await f.api.createAccount(req)).toEqual(totpBody);
    expect(f.calls[0]).toMatchObject({ method: 'POST', path: '/v1/accounts', body: req });
  });

  it('confirmAccount and login', async () => {
    const f = make(() => ok(session));
    expect(await f.api.confirmAccount(confirmReq)).toEqual(session);
    expect(f.calls[0]).toMatchObject({ method: 'POST', path: '/v1/accounts/confirm' });
    const login = { username: 'alice', authKey: b64(1), code: '123456' };
    expect(await f.api.login(login)).toEqual(session);
    expect(f.calls[1]).toMatchObject({ method: 'POST', path: '/v1/login', body: login });
  });

  it('salt decodes to bytes', async () => {
    const f = make(() => ok({ salt: b64(9, 16) }));
    const salt = await f.api.salt('alice');
    expect(salt).toEqual(new Uint8Array(16).fill(9));
    expect(f.calls[0]).toMatchObject({ method: 'POST', path: '/v1/auth/salt', body: { username: 'alice' } });
  });

  it('devices', async () => {
    const f = make(() => ok(devicesBody));
    expect(await f.api.devices()).toEqual(devicesBody);
    expect(f.calls[0]).toMatchObject({ method: 'GET', path: '/v1/devices', token: 'tok' });
    const g = make(() => ok({ devices: [], deviceList: null, deviceListVersion: 0 }));
    expect(await g.api.devices()).toEqual({ devices: [], deviceList: null, deviceListVersion: 0 });
  });

  it('deleteDevice', async () => {
    const f = make(() => ({ status: 204, body: undefined }));
    await expect(f.api.deleteDevice(7)).resolves.toBeUndefined();
    expect(f.calls[0]).toMatchObject({ method: 'DELETE', path: '/v1/devices/7', token: 'tok' });
  });

  it('putDeviceList, putKeys, keyCount', async () => {
    const f = make((req) => ok(req.path === '/v1/device-list' ? { version: 4 } : { oneTimePreKeys: 12 }));
    expect(await f.api.putDeviceList(list)).toBe(4);
    expect(f.calls[0]).toMatchObject({ method: 'PUT', path: '/v1/device-list', body: list, token: 'tok' });
    expect(await f.api.putKeys({ oneTimePreKeys: [{ id: 1, publicKey: b64(1) }] })).toBe(12);
    expect(f.calls[1]).toMatchObject({ method: 'PUT', path: '/v1/keys' });
    expect(await f.api.keyCount()).toBe(12);
    expect(f.calls[2]).toMatchObject({ method: 'GET', path: '/v1/keys/count' });
  });

  it('bundle', async () => {
    const f = make(() => ok(bundleBody));
    expect(await f.api.bundle('bob')).toEqual(bundleBody);
    expect(f.calls[0]).toMatchObject({ method: 'GET', path: '/v1/bundles/bob', token: 'tok' });
  });

  it('url-encodes username path segments', async () => {
    const f = make(() => ok(bundleBody));
    await f.api.bundle('a/b?c#d e');
    expect(f.calls[0]?.path).toBe('/v1/bundles/a%2Fb%3Fc%23d%20e');
    await f.api.send('../x', { deviceListVersion: 1, messages: [] });
    expect(f.calls[1]?.path).toBe('/v1/messages/..%2Fx');
  });

  it('public routes carry no token, authenticated ones do, nothing when there is none', async () => {
    const f = make(() => ok(challengeBody));
    await f.api.challenge();
    expect(f.calls[0]?.token).toBeUndefined();
    const g = make(() => ok({ oneTimePreKeys: 1 }), null);
    await g.api.keyCount();
    expect(g.calls[0]?.token).toBeUndefined();
  });
});

describe('typed calls: errors', () => {
  it('maps a server error code', async () => {
    const f = make(() => err(401, 'invalid_credentials'));
    await expect(f.api.login({ username: 'a', authKey: 'k', code: '1' })).rejects.toMatchObject({
      name: 'OrbitError',
      code: 'invalid_credentials',
      message: 'invalid_credentials',
    });
  });

  it('carries retryAfterSeconds on 429', async () => {
    const f = make(() => err(429, 'rate_limited', 9));
    const e = await f.api.salt('alice').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OrbitError);
    expect(e).toMatchObject({ code: 'rate_limited', retryAfterSeconds: 9 });
  });

  it('turns a transport rejection into network', async () => {
    const f = make(() => Promise.reject(new Error('boom')));
    await expect(f.api.keyCount()).rejects.toMatchObject({ code: 'network' });
  });

  it('unknown or missing error body on a non-2xx is bad_response', async () => {
    for (const body of [undefined, null, {}, { error: 'nope' }, { error: 5 }, 'x', { error: '__proto__' }]) {
      const f = make(() => ({ status: 500, body }));
      await expect(f.api.keyCount()).rejects.toMatchObject({ code: 'bad_response' });
    }
  });

  it('a 3xx or 1xx status is not success', async () => {
    const f = make(() => ({ status: 302, body: undefined }));
    await expect(f.api.keyCount()).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('bundle 404 is unknown_recipient', async () => {
    const f = make(() => err(404, 'not_found'));
    await expect(f.api.bundle('bob')).rejects.toMatchObject({ code: 'unknown_recipient' });
    const g = make(() => ({ status: 404, body: undefined }));
    await expect(g.api.bundle('bob')).rejects.toMatchObject({ code: 'unknown_recipient' });
  });

  it('a throwing getToken is not a network error and never reaches the transport', async () => {
    const calls: TransportRequest[] = [];
    const api = new Api(
      { request: async (r) => (calls.push(r), ok({ oneTimePreKeys: 1 })), connect: () => { throw new Error('x'); } },
      async () => {
        throw new Error('store down');
      },
      () => {},
    );
    await expect(api.keyCount()).rejects.toMatchObject({ code: 'invalid_state' });
    expect(calls).toHaveLength(0);
  });
});

describe('bad_response for wrong-shaped 2xx bodies', () => {
  const wrong: unknown[] = [[], null, {}, 'str', 5, undefined, true];

  async function expectBad(call: (api: Api) => Promise<unknown>, bodies: unknown[]): Promise<void> {
    for (const body of bodies) {
      const f = make(() => ok(body));
      await expect(call(f.api), JSON.stringify(body)).rejects.toMatchObject({ code: 'bad_response' });
    }
  }

  it('devices', async () => {
    await expectBad((a) => a.devices(), [
      ...wrong,
      { ...devicesBody, devices: 'x' },
      { ...devicesBody, devices: [{ id: '1', createdAt: 1 }] },
      { ...devicesBody, devices: [{ id: 1 }] },
      { ...devicesBody, devices: [null] },
      { ...devicesBody, deviceListVersion: '3' },
      { ...devicesBody, deviceListVersion: -1 },
      { ...devicesBody, deviceListVersion: 1.5 },
      { ...devicesBody, deviceList: undefined },
      { ...devicesBody, deviceList: { ...list, deviceIds: [1, 'x'] } },
      { ...devicesBody, deviceList: { ...list, signature: 'not base64url!' } },
      { ...devicesBody, deviceList: { ...list, signature: `${list.signature}=` } },
      { ...devicesBody, deviceList: { ...list, version: 'a' } },
      { ...devicesBody, deviceList: { ...list, username: 5 } },
    ]);
  });

  it('bundle', async () => {
    await expectBad((a) => a.bundle('bob'), [
      ...wrong,
      { ...bundleBody, identityKey: 'not base64url!' },
      { ...bundleBody, identityKey: 5 },
      { ...bundleBody, identityKey: 'a+b/' },
      { ...bundleBody, identityKey: 'A' },
      { ...bundleBody, deviceList: null },
      { ...bundleBody, devices: {} },
      { ...bundleBody, devices: [null] },
      { ...bundleBody, devices: [{ deviceId: '1', signedPreKey: spk }] },
      { ...bundleBody, devices: [{ deviceId: 1 }] },
      { ...bundleBody, devices: [{ deviceId: 1, signedPreKey: { ...spk, publicKey: '!!' } }] },
      { ...bundleBody, devices: [{ deviceId: 1, signedPreKey: { ...spk, id: '1' } }] },
      { ...bundleBody, devices: [{ deviceId: 1, signedPreKey: spk, oneTimePreKey: { id: 1 } }] },
      { ...bundleBody, devices: [{ deviceId: 1, signedPreKey: spk, oneTimePreKey: { id: 1, publicKey: '!!' } }] },
      { ...bundleBody, devices: [{ deviceId: 1, signedPreKey: spk, oneTimePreKey: null }] },
    ]);
  });

  it('keyCount, putKeys, putDeviceList', async () => {
    const bad = [...wrong, { oneTimePreKeys: '5' }, { oneTimePreKeys: -1 }, { oneTimePreKeys: 1.2 }, { oneTimePreKeys: null }];
    await expectBad((a) => a.keyCount(), bad);
    await expectBad((a) => a.putKeys({}), bad);
    await expectBad((a) => a.putDeviceList(list), [...wrong, { version: '1' }, { version: -2 }, {}]);
  });

  it('confirmAccount and login', async () => {
    const bad = [
      ...wrong,
      { token: 5, deviceId: 1 },
      { token: '', deviceId: 1 },
      { token: 't', deviceId: 1 },
      { token: b64(5, 31), deviceId: 1 },
      { token: b64(5, 33), deviceId: 1 },
      { token: `${b64(5).slice(0, 40)}\r\n!`, deviceId: 1 },
      { token: `${b64(5).slice(0, 41)}\n\n`, deviceId: 1 },
      { token: `${b64(5)}=`, deviceId: 1 },
      { token: 'T'.repeat(43), deviceId: 1 },
      { token: b64(5) },
      { token: 't', deviceId: '1' },
      { token: 't', deviceId: -1 },
      { token: 't', deviceId: 4_294_967_296 },
    ];
    await expectBad((a) => a.confirmAccount(confirmReq), bad);
    await expectBad((a) => a.login({ username: 'a', authKey: 'k', code: '1' }), bad);
  });

  it('ids outside 0..2^32-1 are bad_response, 2^32-1 is accepted', async () => {
    const dl = (ids: number[]) => ({ ...list, deviceIds: ids });
    const dev = (n: number) => ({ ...devicesBody, devices: [{ id: n, createdAt: 1 }] });
    const bdev = (n: number) => ({ ...bundleBody, devices: [{ deviceId: n, signedPreKey: spk }] });
    const bspk = (n: number) => ({ ...bundleBody, devices: [{ deviceId: 1, signedPreKey: { ...spk, id: n } }] });
    const botp = (n: number) => ({
      ...bundleBody,
      devices: [{ deviceId: 1, signedPreKey: spk, oneTimePreKey: { id: n, publicKey: b64(4) } }],
    });
    for (const n of [2 ** 32, 2 ** 53]) {
      await expectBad((a) => a.devices(), [dev(n), { ...devicesBody, deviceList: dl([1, n]) }]);
      await expectBad((a) => a.bundle('bob'), [{ ...bundleBody, deviceList: dl([n]) }, bdev(n), bspk(n), botp(n)]);
    }
    const max = 2 ** 32 - 1;
    expect(await make(() => ok(dev(max))).api.devices()).toMatchObject({ devices: [{ id: max }] });
    expect(await make(() => ok({ ...devicesBody, deviceList: dl([1, max]) })).api.devices()).toMatchObject({
      deviceList: { deviceIds: [1, max] },
    });
    for (const body of [bdev(max), bspk(max), botp(max), { ...bundleBody, deviceList: dl([max]) }]) {
      expect(await make(() => ok(body)).api.bundle('bob')).toMatchObject({ identityKey: bundleBody.identityKey });
    }
  });

  it('challenge, createAccount, salt', async () => {
    await expectBad((a) => a.challenge(), [
      ...wrong,
      { ...challengeBody, difficultyBits: '12' },
      { ...challengeBody, challenge: '' },
      { ...challengeBody, expiresAt: null },
    ]);
    await expectBad((a) => a.createAccount({} as never), [
      ...wrong,
      { totp: null },
      { totp: { secret: 1, otpauthUri: 'x' } },
      { totp: { secret: 's' } },
    ]);
    await expectBad((a) => a.salt('alice'), [...wrong, { salt: 5 }, { salt: '!!!' }, { salt: 'A' }]);
  });
});

describe('401 handling', () => {
  it('a 401 on a request with a token calls onUnauthorized exactly once', async () => {
    const f = make(() => err(401, 'invalid_credentials'));
    await expect(f.api.keyCount()).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(f.unauthorized).toBe(1);
    await expect(f.api.devices()).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(f.unauthorized).toBe(2);
  });

  it('a 401 with an unusable body still counts', async () => {
    const f = make(() => ({ status: 401, body: undefined }));
    await expect(f.api.keyCount()).rejects.toMatchObject({ code: 'bad_response' });
    expect(f.unauthorized).toBe(1);
  });

  it('a 401 on an untokened call does not', async () => {
    const f = make(() => err(401, 'invalid_credentials'), null);
    await expect(f.api.keyCount()).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(f.unauthorized).toBe(0);
    const g = make(() => err(401, 'invalid_credentials'));
    await expect(g.api.login({ username: 'a', authKey: 'k', code: '1' })).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(g.unauthorized).toBe(0);
  });

  it('send reports unauthorized and calls onUnauthorized once', async () => {
    const f = make(() => err(401, 'invalid_credentials'));
    expect(await f.api.send('bob', { deviceListVersion: 1, messages: [] })).toEqual({ kind: 'unauthorized' });
    expect(f.unauthorized).toBe(1);
  });

  it('a handler that throws does not change the outcome', async () => {
    const api = new Api(
      { request: async () => err(401, 'invalid_credentials'), connect: () => { throw new Error('x'); } },
      async () => 't',
      () => {
        throw new Error('handler');
      },
    );
    await expect(api.keyCount()).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(await api.send('bob', { deviceListVersion: 1, messages: [] })).toEqual({ kind: 'unauthorized' });
  });
});

describe('send outcomes', () => {
  const req = { deviceListVersion: 3, messages: [{ deviceId: 1, envelope: b64(1) }] };
  async function outcome(res: TransportResponse | Error): Promise<SendOutcome> {
    const f = make(() => (res instanceof Error ? Promise.reject(res) : res));
    return f.api.send('bob', req);
  }

  it('posts to the encoded path with the body and token', async () => {
    const f = make(() => ({ status: 204, body: undefined }));
    await f.api.send('bob', req);
    expect(f.calls[0]).toMatchObject({ method: 'POST', path: '/v1/messages/bob', body: req, token: 'tok' });
  });

  it('ok for 204 (with or without a body); another 2xx is server (transient)', async () => {
    expect(await outcome({ status: 204, body: undefined })).toEqual({ kind: 'ok' });
    expect(await outcome({ status: 204, body: { junk: 1 } })).toEqual({ kind: 'ok' });
    expect(await outcome({ status: 200, body: undefined })).toEqual({ kind: 'server' });
    expect(await outcome({ status: 200, body: 'x' })).toEqual({ kind: 'server' });
    expect(await outcome({ status: 201, body: {} })).toEqual({ kind: 'server' });
  });

  it('stale, not_found, queue_full', async () => {
    expect(await outcome(err(409, 'stale_device_list'))).toEqual({ kind: 'stale' });
    expect(await outcome(err(404, 'not_found'))).toEqual({ kind: 'not_found' });
    expect(await outcome({ status: 404, body: undefined })).toEqual({ kind: 'not_found' });
    expect(await outcome(err(429, 'queue_full'))).toEqual({ kind: 'queue_full' });
  });

  it('rate_limited with retry seconds, default 1', async () => {
    expect(await outcome(err(429, 'rate_limited', 7))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 7 });
    expect(await outcome(err(429, 'rate_limited'))).toEqual({ kind: 'rate_limited', retryAfterSeconds: 1 });
    expect(await outcome({ status: 429, body: undefined })).toEqual({ kind: 'rate_limited', retryAfterSeconds: 1 });
  });

  it('busy, server', async () => {
    expect(await outcome(err(503, 'busy'))).toEqual({ kind: 'busy' });
    expect(await outcome(err(500, 'internal'))).toEqual({ kind: 'server' });
    expect(await outcome({ status: 502, body: undefined })).toEqual({ kind: 'server' });
    expect(await outcome({ status: 503, body: undefined })).toEqual({ kind: 'server' });
  });

  it('rejected for 400, 413 and other 4xx', async () => {
    expect(await outcome(err(400, 'invalid_request'))).toEqual({ kind: 'rejected', status: 400 });
    expect(await outcome(err(413, 'too_large'))).toEqual({ kind: 'rejected', status: 413 });
    expect(await outcome(err(409, 'duplicate_prekey'))).toEqual({ kind: 'rejected', status: 409 });
  });

  it('network on rejection, and never throws', async () => {
    expect(await outcome(new Error('down'))).toEqual({ kind: 'network' });
    const api = new Api(
      { request: async () => ok(null), connect: () => { throw new Error('x'); } },
      async () => {
        throw new Error('store');
      },
      () => {},
    );
    expect(await api.send('bob', req)).toEqual({ kind: 'network' });
  });
});

describe('plan 07 api calls', () => {
  const token = new Uint8Array(16).fill(9);
  const tokenB64 = b64(9, 16);
  const identityBody = { identityKey: b64(3), deviceList: list };

  it('putDeliveryToken PUTs the token with the bearer and resolves on 204', async () => {
    const f = make(() => ({ status: 204, body: undefined }));
    await expect(f.api.putDeliveryToken(token)).resolves.toBeUndefined();
    expect(f.calls[0]).toMatchObject({ method: 'PUT', path: '/v1/account/delivery-token', token: 'tok', body: { token: tokenB64 } });
  });

  it('identity returns the validated record; 404 is not_found', async () => {
    const f = make(() => ok(identityBody));
    expect(await f.api.identity('bob')).toEqual(identityBody);
    expect(f.calls[0]).toMatchObject({ method: 'GET', path: '/v1/identity/bob', token: 'tok' });
    const g = make(() => err(404, 'not_found'));
    await expect(g.api.identity('bob')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('sealedSend carries the delivery header and no authorization, whatever the session', async () => {
    const f = make(() => ({ status: 204, body: undefined }));
    expect(await f.api.sealedSend('bob', token, { deviceListVersion: 1, messages: [] })).toEqual({ kind: 'ok' });
    const c = f.calls[0]!;
    expect(c).toMatchObject({ method: 'POST', path: '/v1/sealed/messages/bob', headers: { 'orbit-delivery-token': tokenB64 } });
    expect(c.token).toBeUndefined();
    expect(Object.keys(c.headers ?? {}).map((k) => k.toLowerCase())).not.toContain('authorization');
  });

  it('sealedBundle carries the header, no authorization, and returns the bundle', async () => {
    const f = make(() => ok(bundleBody));
    expect(await f.api.sealedBundle('bob', token)).toEqual(bundleBody);
    const c = f.calls[0]!;
    expect(c).toMatchObject({ method: 'GET', path: '/v1/sealed/bundles/bob', headers: { 'orbit-delivery-token': tokenB64 } });
    expect(c.token).toBeUndefined();
    const g = make(() => err(404, 'not_found'));
    await expect(g.api.sealedBundle('bob', token)).rejects.toMatchObject({ code: 'unknown_recipient' });
  });

  it('a sealed 401 bad_delivery_token is a result and never signs the session out', async () => {
    const f = make(() => err(401, 'bad_delivery_token'));
    expect(await f.api.sealedSend('bob', token, { deviceListVersion: 1, messages: [] })).toEqual({ kind: 'bad_delivery_token' });
    expect(await f.api.sealedBundle('bob', token)).toEqual({ kind: 'bad_delivery_token' });
    expect(f.unauthorized).toBe(0);
  });

  it('sealedSend maps the other answers like send', async () => {
    const cases: [TransportResponse, SendOutcome][] = [
      [err(409, 'stale_device_list'), { kind: 'stale' }],
      [err(404, 'not_found'), { kind: 'not_found' }],
      [err(429, 'rate_limited', 7), { kind: 'rate_limited', retryAfterSeconds: 7 }],
      [err(429, 'queue_full'), { kind: 'queue_full' }],
      [err(500, 'internal'), { kind: 'server' }],
      [{ status: 200, body: {} }, { kind: 'server' }],
      [err(400, 'invalid_request'), { kind: 'rejected', status: 400 }],
    ];
    for (const [res, want] of cases) {
      const f = make(() => res);
      expect(await f.api.sealedSend('bob', token, { deviceListVersion: 1, messages: [] })).toEqual(want);
      expect(f.unauthorized).toBe(0);
    }
    const down = new Api({ request: async () => { throw new Error('x'); }, connect: () => { throw new Error('x'); } }, async () => null, () => {});
    expect(await down.sealedSend('bob', token, { deviceListVersion: 1, messages: [] })).toEqual({ kind: 'network' });
  });
});

describe('blob API', () => {
  const ID = 'AAAAAAAAAAAAAAAAAAAAAA';

  it('uploadBlob posts the bytes with the token and returns the id', async () => {
    const f = make(() => ({ status: 200, body: { id: ID } }));
    const bytes = new Uint8Array([1, 2]);
    expect(await f.api.uploadBlob(bytes)).toBe(ID);
    expect(f.calls[0]).toMatchObject({ method: 'POST', path: '/v1/blobs', token: 'tok', bytes });
  });

  it.each([{ id: 'short' }, { id: 'AAAAAAAAAAAAAAAAAAAAAB' }, { id: ID, extra: 1 }, { id: 5 }, 'x', null])(
    'uploadBlob rejects a malformed reply %j as bad_response',
    async (body) => {
      const f = make(() => ({ status: 200, body }));
      await expect(f.api.uploadBlob(new Uint8Array(1))).rejects.toMatchObject({ code: 'bad_response' });
    },
  );

  it('uploadBlob maps too_large and rate_limited', async () => {
    await expect(make(() => ({ status: 413, body: { error: 'too_large' } })).api.uploadBlob(new Uint8Array(1))).rejects.toMatchObject({ code: 'too_large' });
    const f = make(() => ({ status: 429, body: { error: 'rate_limited' }, retryAfterSeconds: 7 }));
    await expect(f.api.uploadBlob(new Uint8Array(1))).rejects.toMatchObject({ code: 'rate_limited', retryAfterSeconds: 7 });
  });

  it('downloadBlob sends no token and returns the bytes', async () => {
    const f = make(() => ({ status: 200, body: new Uint8Array([5, 6]) }));
    expect([...(await f.api.downloadBlob(ID))!]).toEqual([5, 6]);
    expect(f.calls[0]!.token).toBeUndefined();
    expect(f.calls[0]).toMatchObject({ method: 'GET', path: `/v1/blobs/${ID}`, expect: 'bytes' });
    expect(f.calls[0]!.headers?.['authorization']).toBeUndefined();
  });

  it('downloadBlob answers null on 404 and bad_response for a non-bytes 200', async () => {
    expect(await make(() => ({ status: 404, body: { error: 'not_found' } })).api.downloadBlob(ID)).toBeNull();
    await expect(make(() => ({ status: 200, body: { id: 1 } })).api.downloadBlob(ID)).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('downloadBlob throws network when the transport fails', async () => {
    const f = make(() => {
      throw new Error('down');
    });
    await expect(f.api.downloadBlob(ID)).rejects.toMatchObject({ code: 'network' });
  });
});
