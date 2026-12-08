import { describe, expect, it } from 'vitest';
import {
  ByteReader, concat, equal, fromBase64Url, fromHex, fromUtf8, sodium, toBase64Url, toHex,
  u16be, u32be, u64be, u8, utf8,
} from '../src/index';

describe('bytes', () => {
  it('round-trips base64url without padding', () => {
    const b = fromHex('fbff00'); expect(toBase64Url(b)).toBe('-_8A'); expect(fromBase64Url('-_8A')).toEqual(b);
  });
  it('encodes big-endian integers', () => {
    expect(toHex(u32be(0x01020304))).toBe('01020304');
    expect(toHex(u64be(2 ** 40 + 5))).toBe('0000010000000005');
    expect(() => u64be(2 ** 53)).toThrow();
  });
  it('compares in constant time and handles length mismatch', () => {
    expect(equal(fromHex('0102'), fromHex('0102'))).toBe(true);
    expect(equal(fromHex('0102'), fromHex('0103'))).toBe(false);
    expect(equal(fromHex('0102'), fromHex('01'))).toBe(false);
  });
  it('ByteReader reads fields and rejects short or trailing input', () => {
    const r = new ByteReader(concat(u8(1), u16be(2), u32be(3), u64be(4), utf8('ab')));
    expect([r.u8(), r.u16(), r.u32(), r.u64()]).toEqual([1, 2, 3, 4]);
    expect(fromUtf8(r.bytes(2))).toBe('ab'); r.end();
    expect(() => new ByteReader(u8(1)).u32()).toThrowError(expect.objectContaining({ code: 'bad_length' }));
    const t = new ByteReader(u16be(1)); t.u8(); expect(() => t.end()).toThrowError(expect.objectContaining({ code: 'bad_length' }));
  });
  it('sodium() is ready after initCrypto()', () => { expect(sodium().crypto_box_PUBLICKEYBYTES).toBe(32); });
});
