import {
  createInitiatorSession,
  equal,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateSignedPreKey,
  signDeviceList,
  toBase64Url,
  type IdentityKeyPair,
} from '@orbit/crypto';
import type { BundleDeviceWire, BundleResponse } from '@orbit/protocol';
import { describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { verifyBundle } from '../src/recipients';

const b64 = toBase64Url;

interface MakeOpts {
  /** Device ids that appear in `devices` (default: every listed id). */
  present?: number[];
  /** Device ids that get a one-time prekey (default: none). */
  withOtp?: number[];
  /** Identity that signs the device list (default: the bundle identity). */
  listSigner?: IdentityKeyPair;
  /** Identity that signs the signed prekeys (default: the bundle identity). */
  prekeySigner?: IdentityKeyPair;
  /** The username inside the signed list. */
  listUsername?: string;
}

function makeDevice(signer: IdentityKeyPair, deviceId: number, otp: boolean): BundleDeviceWire {
  const spk = generateSignedPreKey(signer, deviceId + 10, 0);
  const dev: BundleDeviceWire = {
    deviceId,
    signedPreKey: { id: spk.id, publicKey: b64(spk.keyPair.publicKey), signature: b64(spk.signature) },
  };
  if (otp) {
    const [k] = generateOneTimePreKeys(deviceId * 100 + 1, 1);
    if (k === undefined) throw new Error('no prekey');
    dev.oneTimePreKey = { id: k.id, publicKey: b64(k.keyPair.publicKey) };
  }
  return dev;
}

function makeBundle(
  identity: IdentityKeyPair,
  username: string,
  version: number,
  deviceIds: number[],
  opts: MakeOpts = {},
): BundleResponse {
  const signed = signDeviceList(opts.listSigner ?? identity, {
    username: opts.listUsername ?? username,
    version,
    deviceIds,
  });
  const present = opts.present ?? deviceIds;
  const withOtp = opts.withOtp ?? [];
  return {
    identityKey: b64(identity.signing.publicKey),
    deviceList: {
      username: signed.list.username,
      version: signed.list.version,
      deviceIds: signed.list.deviceIds,
      signature: b64(signed.signature),
    },
    devices: present.map((id) => makeDevice(opts.prekeySigner ?? identity, id, withOtp.includes(id))),
  };
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

function badResponse(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(OrbitError);
  expect((caught as OrbitError).code).toBe('bad_response');
  expect((caught as OrbitError).message).toBe('bad_response');
}

const alice = generateIdentityKeyPair();

describe('verifyBundle: ok', () => {
  it('accepts two devices, with and without a one-time prekey, and yields usable bundles', () => {
    const wire = makeBundle(alice, 'alice', 3, [1, 2], { withOtp: [2] });
    const v = verifyBundle('alice', undefined, 0, wire);
    expect(v.kind).toBe('ok');
    if (v.kind !== 'ok') throw new Error('unreachable');
    expect(equal(v.identityKey, alice.signing.publicKey)).toBe(true);
    expect(v.list).toEqual({ username: 'alice', version: 3, deviceIds: [1, 2] });
    expect(v.devices.map((d) => d.deviceId)).toEqual([1, 2]);
    const [d1, d2] = v.devices;
    expect(d1?.bundle.oneTimePreKey).toBeUndefined();
    expect(d1?.bundle.oneTimePreKeyId).toBeUndefined();
    expect(d2?.bundle.oneTimePreKeyId).toBe(201);
    expect(d2?.bundle.oneTimePreKey?.length).toBe(32);
    const bob = generateIdentityKeyPair();
    for (const d of v.devices) expect(() => createInitiatorSession(bob, d.bundle)).not.toThrow();
  });

  it('accepts an empty devices array', () => {
    const wire = makeBundle(alice, 'alice', 1, [1], { present: [] });
    const v = verifyBundle('alice', undefined, 0, wire);
    expect(v.kind).toBe('ok');
    if (v.kind === 'ok') expect(v.devices).toEqual([]);
  });

  it('accepts a listed device that is missing from devices', () => {
    const wire = makeBundle(alice, 'alice', 1, [1, 2, 3], { present: [1, 3] });
    const v = verifyBundle('alice', undefined, 0, wire);
    expect(v.kind).toBe('ok');
    if (v.kind === 'ok') expect(v.devices.map((d) => d.deviceId)).toEqual([1, 3]);
  });
});

describe('verifyBundle: pinning', () => {
  it('accepts first sight and an equal pin', () => {
    const wire = makeBundle(alice, 'alice', 1, [1]);
    expect(verifyBundle('alice', undefined, 0, wire).kind).toBe('ok');
    expect(verifyBundle('alice', alice.signing.publicKey, 0, wire).kind).toBe('ok');
  });

  it('reports changed when the pin differs and the list verifies under the new key', () => {
    const other = generateIdentityKeyPair();
    const wire = makeBundle(alice, 'alice', 1, [1]);
    const v = verifyBundle('alice', other.signing.publicKey, 0, wire);
    expect(v.kind).toBe('changed');
    expect(equal(v.identityKey, alice.signing.publicKey)).toBe(true);
    expect('devices' in v).toBe(false);
  });

  it('does not hold a changed identity to the old key list version', () => {
    const other = generateIdentityKeyPair();
    const wire = makeBundle(alice, 'alice', 1, [1]);
    expect(verifyBundle('alice', other.signing.publicKey, 50, wire).kind).toBe('changed');
  });

  it('does not require device prekeys to verify for changed', () => {
    const other = generateIdentityKeyPair();
    const wire = makeBundle(alice, 'alice', 1, [1], { prekeySigner: other });
    expect(verifyBundle('alice', other.signing.publicKey, 0, wire).kind).toBe('changed');
  });

  it('still shape-checks a changed bundle', () => {
    const other = generateIdentityKeyPair();
    const wire = clone(makeBundle(alice, 'alice', 1, [1]));
    (wire.devices[0] as unknown as Record<string, unknown>)['deviceId'] = -1;
    badResponse(() => verifyBundle('alice', other.signing.publicKey, 0, wire));
  });

  it('rejects a differing pin whose list is signed by a third key', () => {
    const other = generateIdentityKeyPair();
    const third = generateIdentityKeyPair();
    const wire = makeBundle(alice, 'alice', 1, [1], { listSigner: third });
    badResponse(() => verifyBundle('alice', other.signing.publicKey, 0, wire));
  });

  it('rejects a list signed by another key even with no pin', () => {
    const third = generateIdentityKeyPair();
    const wire = makeBundle(alice, 'alice', 1, [1], { listSigner: third });
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
  });
});

describe('verifyBundle: list rules', () => {
  it('rejects an older list and accepts an equal version', () => {
    const wire = makeBundle(alice, 'alice', 4, [1]);
    badResponse(() => verifyBundle('alice', undefined, 5, wire));
    expect(verifyBundle('alice', undefined, 4, wire).kind).toBe('ok');
    expect(verifyBundle('alice', undefined, 3, wire).kind).toBe('ok');
  });

  it('rejects a list for another username', () => {
    const wire = makeBundle(alice, 'alice', 1, [1], { listUsername: 'mallory' });
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
    badResponse(() => verifyBundle('alice', alice.signing.publicKey, 0, wire));
    const other = generateIdentityKeyPair();
    badResponse(() => verifyBundle('alice', other.signing.publicKey, 0, wire));
  });

  it('rejects a device that is not in the list', () => {
    const wire = makeBundle(alice, 'alice', 1, [1, 2], { present: [1, 2, 3] });
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
  });

  it('rejects duplicate device entries', () => {
    const wire = makeBundle(alice, 'alice', 1, [1, 2], { present: [1, 1] });
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
  });

  it('rejects a tampered list', () => {
    const wire = clone(makeBundle(alice, 'alice', 1, [1]));
    wire.deviceList.deviceIds = [1, 2];
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
  });
});

describe('verifyBundle: prekeys', () => {
  it('rejects a bad signed prekey signature', () => {
    const wire = clone(makeBundle(alice, 'alice', 1, [1]));
    const dev = wire.devices[0];
    if (dev === undefined) throw new Error('no device');
    const sig = dev.signedPreKey.signature;
    dev.signedPreKey.signature = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
  });

  it('rejects a signed prekey signed by another identity', () => {
    const third = generateIdentityKeyPair();
    const wire = makeBundle(alice, 'alice', 1, [1, 2], { prekeySigner: third });
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
  });

  it('rejects a one-time prekey id without a key and a key without an id', () => {
    const noKey = clone(makeBundle(alice, 'alice', 1, [1], { withOtp: [1] }));
    const noId = clone(noKey);
    const a = noKey.devices[0]?.oneTimePreKey as unknown as Record<string, unknown>;
    delete a['publicKey'];
    badResponse(() => verifyBundle('alice', undefined, 0, noKey));
    const b = noId.devices[0]?.oneTimePreKey as unknown as Record<string, unknown>;
    delete b['id'];
    badResponse(() => verifyBundle('alice', undefined, 0, noId));
  });

  it('rejects a one-time prekey with the reserved id 0', () => {
    const wire = clone(makeBundle(alice, 'alice', 1, [1], { withOtp: [1] }));
    const o = wire.devices[0]?.oneTimePreKey;
    if (o === undefined) throw new Error('no otp');
    o.id = 0;
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
  });

  it('rejects a one-time prekey of the wrong length', () => {
    const wire = clone(makeBundle(alice, 'alice', 1, [1], { withOtp: [1] }));
    const o = wire.devices[0]?.oneTimePreKey;
    if (o === undefined) throw new Error('no otp');
    o.publicKey = b64(new Uint8Array(31).fill(7));
    badResponse(() => verifyBundle('alice', undefined, 0, wire));
  });
});

describe('verifyBundle: garbage', () => {
  const good = (): BundleResponse => clone(makeBundle(alice, 'alice', 1, [1, 2], { withOtp: [1] }));
  const mutate = (fn: (w: Record<string, unknown>) => void): unknown => {
    const w = good() as unknown as Record<string, unknown>;
    fn(w);
    return w;
  };
  const dev = (w: Record<string, unknown>, i = 0): Record<string, unknown> =>
    (w['devices'] as Record<string, unknown>[])[i] as Record<string, unknown>;

  const cases: [string, () => unknown][] = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['empty array', () => []],
    ['empty object', () => ({})],
    ['string', () => 'x'],
    ['number', () => 42],
    ['identityKey number', () => mutate((w) => (w['identityKey'] = 5))],
    ['identityKey 31 bytes', () => mutate((w) => (w['identityKey'] = b64(new Uint8Array(31).fill(1))))],
    ['identityKey 33 bytes', () => mutate((w) => (w['identityKey'] = b64(new Uint8Array(33).fill(1))))],
    ['identityKey empty', () => mutate((w) => (w['identityKey'] = ''))],
    ['identityKey bad chars', () => mutate((w) => (w['identityKey'] = 'not*base64'))],
    ['identityKey padded', () => mutate((w) => (w['identityKey'] = `${String(w['identityKey'])}=`))],
    ['devices object', () => mutate((w) => (w['devices'] = {}))],
    ['devices missing', () => mutate((w) => delete w['devices'])],
    ['devices null entry', () => mutate((w) => ((w['devices'] as unknown[])[0] = null))],
    ['deviceList missing', () => mutate((w) => delete w['deviceList'])],
    ['deviceList null', () => mutate((w) => (w['deviceList'] = null))],
    ['deviceId -1', () => mutate((w) => (dev(w)['deviceId'] = -1))],
    ['deviceId 1.5', () => mutate((w) => (dev(w)['deviceId'] = 1.5))],
    ['deviceId 2**33', () => mutate((w) => (dev(w)['deviceId'] = 2 ** 33))],
    ['deviceId string', () => mutate((w) => (dev(w)['deviceId'] = '1'))],
    ['deviceId NaN', () => mutate((w) => (dev(w)['deviceId'] = Number.NaN))],
    ['publicKey not base64', () => mutate((w) => ((dev(w)['signedPreKey'] as Record<string, unknown>)['publicKey'] = 'not*base64'))],
    ['signature number', () => mutate((w) => ((dev(w)['signedPreKey'] as Record<string, unknown>)['signature'] = 1))],
    ['signedPreKey id -1', () => mutate((w) => ((dev(w)['signedPreKey'] as Record<string, unknown>)['id'] = -1))],
    ['signedPreKey missing', () => mutate((w) => delete dev(w)['signedPreKey'])],
    ['otp null', () => mutate((w) => (dev(w)['oneTimePreKey'] = null))],
    ['otp string', () => mutate((w) => (dev(w)['oneTimePreKey'] = 'x'))],
    ['list version -1', () => mutate((w) => ((w['deviceList'] as Record<string, unknown>)['version'] = -1))],
    ['list version 1.5', () => mutate((w) => ((w['deviceList'] as Record<string, unknown>)['version'] = 1.5))],
    ['list username number', () => mutate((w) => ((w['deviceList'] as Record<string, unknown>)['username'] = 5))],
    ['list deviceIds object', () => mutate((w) => ((w['deviceList'] as Record<string, unknown>)['deviceIds'] = {}))],
    ['list deviceIds empty', () => mutate((w) => ((w['deviceList'] as Record<string, unknown>)['deviceIds'] = []))],
    ['list deviceIds with string', () => mutate((w) => ((w['deviceList'] as Record<string, unknown>)['deviceIds'] = ['1']))],
    ['list signature short', () => mutate((w) => ((w['deviceList'] as Record<string, unknown>)['signature'] = b64(new Uint8Array(10))))],
    ['too many devices', () => mutate((w) => (w['devices'] = Array.from({ length: 65 }, () => dev(w))))],
  ];

  it.each(cases)('%s throws exactly OrbitError(bad_response)', (_name, make) => {
    badResponse(() => verifyBundle('alice', undefined, 0, make()));
    badResponse(() => verifyBundle('alice', alice.signing.publicKey, 0, make()));
  });

  it('survives a hostile object whose getters throw', () => {
    const hostile = {
      get identityKey(): string {
        throw new TypeError('boom');
      },
    };
    badResponse(() => verifyBundle('alice', undefined, 0, hostile));
  });

  it('survives a hostile pinned value and cachedListVersion', () => {
    const wire = makeBundle(alice, 'alice', 1, [1]);
    badResponse(() => verifyBundle('alice', undefined, -1, wire));
    badResponse(() => verifyBundle('alice', undefined, Number.NaN, wire));
  });

  it('does not mutate the wire value', () => {
    const wire = makeBundle(alice, 'alice', 1, [2, 1], { withOtp: [1] });
    const before = JSON.stringify(wire);
    verifyBundle('alice', undefined, 0, wire);
    expect(JSON.stringify(wire)).toBe(before);
  });
});
