import { describe, expect, it } from 'vitest';
import {
  concat,
  CryptoError,
  encodeDeviceList,
  generateIdentityKeyPair,
  signDeviceList,
  verify,
  verifyDeviceList,
  type DeviceList,
  type SignedDeviceList,
} from '../src/index';

const list = (over: Partial<DeviceList> = {}): DeviceList => ({
  username: 'alice',
  version: 3,
  deviceIds: [1, 2],
  ...over,
});

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CryptoError);
    return (e as CryptoError).code;
  }
  return undefined;
}

describe('device lists', () => {
  const id = generateIdentityKeyPair();
  const pub = id.signing.publicKey;

  it('round-trips sign and verify', () => {
    const signed = signDeviceList(id, list({ deviceIds: [3, 1, 2] }));
    expect(signed.signature.length).toBe(64);
    expect(verifyDeviceList(pub, signed, 3)).toEqual({ username: 'alice', version: 3, deviceIds: [1, 2, 3] });
  });

  it('rejects an added device id', () => {
    const signed = signDeviceList(id, list());
    const tampered: SignedDeviceList = { ...signed, list: { ...signed.list, deviceIds: [1, 2, 9] } };
    expect(code(() => verifyDeviceList(pub, tampered, 0))).toBe('bad_signature');
  });

  it('rejects a changed username', () => {
    const signed = signDeviceList(id, list());
    const tampered: SignedDeviceList = { ...signed, list: { ...signed.list, username: 'mallory' } };
    expect(code(() => verifyDeviceList(pub, tampered, 0))).toBe('bad_signature');
  });

  it('rejects a list signed by another identity', () => {
    const signed = signDeviceList(generateIdentityKeyPair(), list());
    expect(code(() => verifyDeviceList(pub, signed, 0))).toBe('bad_signature');
  });

  it('rejects stale versions', () => {
    const signed = signDeviceList(id, list({ version: 3 }));
    expect(code(() => verifyDeviceList(pub, signed, 4))).toBe('stale_device_list');
  });

  it('accepts version === minVersion', () => {
    const signed = signDeviceList(id, list({ version: 4 }));
    expect(verifyDeviceList(pub, signed, 4).version).toBe(4);
  });

  it('checks the signature before staleness', () => {
    const signed = signDeviceList(generateIdentityKeyPair(), list({ version: 3 }));
    expect(code(() => verifyDeviceList(pub, signed, 4))).toBe('bad_signature');
  });

  it('encodes ids in sorted order', () => {
    expect(encodeDeviceList(list({ deviceIds: [3, 1, 2] }))).toEqual(encodeDeviceList(list({ deviceIds: [1, 2, 3] })));
  });

  it('pins the encoding', () => {
    const expected = Uint8Array.of(
      0x01, 2, 0x61, 0x6c, // version, len, 'al'
      0, 0, 0, 0, 0, 0, 0, 5, // version 5
      0, 2, // count
      0, 0, 0, 1, 0, 0, 0, 2, // ids sorted
    );
    expect(encodeDeviceList({ username: 'al', version: 5, deviceIds: [2, 1] })).toEqual(expected);
  });

  it('rejects duplicate, empty and oversized id lists', () => {
    expect(code(() => encodeDeviceList(list({ deviceIds: [1, 1] })))).toBe('bad_length');
    expect(code(() => encodeDeviceList(list({ deviceIds: [] })))).toBe('bad_length');
    const sixtyFive = Array.from({ length: 65 }, (_, i) => i);
    expect(code(() => encodeDeviceList(list({ deviceIds: sixtyFive })))).toBe('bad_length');
    expect(encodeDeviceList(list({ deviceIds: sixtyFive.slice(0, 64) })).length).toBe(2 + 5 + 8 + 2 + 64 * 4);
    expect(code(() => signDeviceList(id, list({ deviceIds: sixtyFive })))).toBe('bad_length');
  });

  it('rejects bad versions', () => {
    for (const v of [-1, 1.5, 2 ** 53, NaN]) {
      expect(code(() => encodeDeviceList(list({ version: v })))).toBe('bad_length');
    }
    const signed = signDeviceList(id, list());
    for (const m of [-1, 1.5, 2 ** 53]) {
      expect(code(() => verifyDeviceList(pub, signed, m))).toBe('bad_length');
    }
  });

  it('rejects bad ids', () => {
    for (const d of [-1, 1.5, 0x100000000]) {
      expect(code(() => encodeDeviceList(list({ deviceIds: [d] })))).toBe('bad_length');
    }
    expect(encodeDeviceList(list({ deviceIds: [0xffffffff] })).length).toBe(2 + 5 + 8 + 2 + 4);
  });

  it('validates usernames', () => {
    expect(code(() => encodeDeviceList(list({ username: '' })))).toBe('bad_length');
    expect(code(() => encodeDeviceList(list({ username: 'a'.repeat(256) })))).toBe('bad_length');
    expect(encodeDeviceList(list({ username: 'a'.repeat(255) }))[1]).toBe(255);
    expect(code(() => encodeDeviceList(list({ username: 'ab\uD800' })))).toBe('bad_length');
  });

  it('rejects a bad identity key length', () => {
    const signed = signDeviceList(id, list());
    expect(code(() => verifyDeviceList(pub.slice(0, 31), signed, 0))).toBe('bad_length');
  });

  it('rejects a signature that is not 64 bytes', () => {
    const signed = signDeviceList(id, list());
    expect(code(() => verifyDeviceList(pub, { ...signed, signature: signed.signature.slice(0, 63) }, 0))).toBe(
      'bad_signature',
    );
    expect(code(() => verifyDeviceList(pub, { ...signed, signature: new Uint8Array(65) }, 0))).toBe('bad_signature');
  });

  it('signs exactly prefix || encoding', () => {
    const signed = signDeviceList(id, { username: 'al', version: 5, deviceIds: [2, 1] });
    const encoding = Uint8Array.of(0x01, 2, 0x61, 0x6c, 0, 0, 0, 0, 0, 0, 0, 5, 0, 2, 0, 0, 0, 1, 0, 0, 0, 2);
    const prefix = Uint8Array.from('Orbit_DeviceList_v1', (c) => c.charCodeAt(0));
    expect(verify(pub, concat(prefix, encoding), signed.signature)).toBe(true);
    expect(verify(pub, encoding, signed.signature)).toBe(false);
  });

  it('pins the u64 version encoding across the 32-bit boundary', () => {
    const head = Uint8Array.of(0x01, 2, 0x61, 0x6c);
    const tail = Uint8Array.of(0, 1, 0, 0, 0, 7);
    const enc = (version: number) => encodeDeviceList({ username: 'al', version, deviceIds: [7] });
    expect(enc(2 ** 32 + 5)).toEqual(concat(head, Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 5), tail));
    expect(enc(2 ** 53 - 1)).toEqual(concat(head, Uint8Array.of(0, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), tail));
  });

  it('never mutates inputs and returns fresh objects', () => {
    const input = list({ deviceIds: [3, 1, 2] });
    const signed = signDeviceList(id, input);
    expect(input.deviceIds).toEqual([3, 1, 2]);
    expect(signed.list).not.toBe(input);
    expect(signed.list.deviceIds).toEqual([1, 2, 3]);
    const unsorted: SignedDeviceList = { list: { ...signed.list, deviceIds: [3, 1, 2] }, signature: signed.signature };
    const out = verifyDeviceList(pub, unsorted, 0);
    expect(unsorted.list.deviceIds).toEqual([3, 1, 2]);
    expect(out).not.toBe(unsorted.list);
    expect(out.deviceIds).toEqual([1, 2, 3]);
  });
});
