import { describe, expect, it } from 'vitest';
import { CryptoError } from '../src/errors';
import { concat, fromHex, u64be } from '../src/bytes';
import { sha256 } from '../src/primitives';
import { leadingZeroBits, solvePow, verifyPow } from '../src/pow';

const challenge = fromHex('a1b2c3d4e5f60718293a4b5c6d7e8f90');

function badLength(fn: () => unknown): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CryptoError);
    expect((e as CryptoError).code).toBe('bad_length');
    return;
  }
  throw new Error('expected CryptoError(bad_length)');
}

describe('leadingZeroBits', () => {
  it('counts leading zero bits', () => {
    expect(leadingZeroBits(fromHex('00ff'))).toBe(8);
    expect(leadingZeroBits(fromHex('000f'))).toBe(12);
    expect(leadingZeroBits(fromHex('80'))).toBe(0);
    expect(leadingZeroBits(fromHex('01'))).toBe(7);
  });
  it('handles all-zero and empty input', () => {
    expect(leadingZeroBits(new Uint8Array(32))).toBe(256);
    expect(leadingZeroBits(new Uint8Array(0))).toBe(0);
  });
});

describe('solvePow / verifyPow', () => {
  it('solves and verifies at 12 bits, with a genuinely qualifying hash', () => {
    const copy = challenge.slice();
    const nonce = solvePow(challenge, 12);
    expect(challenge).toEqual(copy);
    expect(verifyPow(challenge, 12, nonce)).toBe(true);
    expect(verifyPow(challenge, 8, nonce)).toBe(true);
    expect(verifyPow(challenge, 0, nonce)).toBe(true);
    const h = sha256(concat(challenge, u64be(nonce)));
    expect(leadingZeroBits(h)).toBeGreaterThanOrEqual(12);
  });
  it('fails against a different challenge', () => {
    const nonce = solvePow(challenge, 12);
    const other = challenge.slice();
    other[0] = (other[0] ?? 0) ^ 0xff;
    expect(verifyPow(other, 12, nonce)).toBe(false);
  });
  it('difficulty 0 returns nonce 0 which verifies', () => {
    expect(solvePow(challenge, 0)).toBe(0);
    expect(verifyPow(challenge, 0, 0)).toBe(true);
  });
  it('returns false for invalid nonces', () => {
    for (const n of [-1, 1.5, NaN, Infinity, -Infinity, 2 ** 53]) {
      expect(verifyPow(challenge, 12, n)).toBe(false);
    }
  });
  it('rejects bad difficulty', () => {
    for (const d of [257, -1, 1.5, NaN]) {
      badLength(() => solvePow(challenge, d));
      badLength(() => verifyPow(challenge, d, 0));
    }
  });
  it('rejects empty challenge', () => {
    badLength(() => solvePow(new Uint8Array(0), 4));
    badLength(() => verifyPow(new Uint8Array(0), 4, 0));
  });
});
