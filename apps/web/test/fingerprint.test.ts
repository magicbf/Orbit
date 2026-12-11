import { describe, expect, it } from 'vitest';
import { fingerprint } from '../src/app/fingerprint';

describe('fingerprint', () => {
  it('known SHA-256 vector gives five groups of eight hex characters', () => {
    // "abc" is YWJj in base64url; SHA-256("abc") = ba7816bf 8f01cfea 414140de 5dae2223 b00361a3 96177a9c ...
    expect(fingerprint('YWJj')).toBe('ba7816bf 8f01cfea 414140de 5dae2223 b00361a3');
    // A 32-byte key (the size of an identity key): the format holds.
    const key = 'A'.repeat(43);
    expect(fingerprint(key)).toMatch(/^[0-9a-f]{8}( [0-9a-f]{8}){4}$/);
  });

  it('different keys differ', () => {
    const a = fingerprint('A'.repeat(43));
    const b = fingerprint('B'.repeat(42) + 'A');
    expect(a).not.toBe(b);
    expect(fingerprint('A'.repeat(43))).toBe(a);
  });

  it('invalid base64url throws RangeError', () => {
    expect(() => fingerprint('not base64!')).toThrow(RangeError);
    expect(() => fingerprint('YWJj=')).toThrow(RangeError);
    expect(() => fingerprint('YW+j')).toThrow(RangeError);
    expect(() => fingerprint('')).toThrow(RangeError);
  });
});
