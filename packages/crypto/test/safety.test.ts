import { describe, expect, it } from 'vitest';
import {
  concat,
  CryptoError,
  formatSafetyNumber,
  randomBytes,
  safetyNumber,
  safetyQrPayload,
  sha512,
  utf8,
  verifySafetyQr,
} from '../src/index';

const aliceKey = randomBytes(32);
const bobKey = randomBytes(32);
const carolKey = randomBytes(32);

describe('safety numbers', () => {
  it('both sides compute the same 60-digit string', () => {
    const a = safetyNumber('alice', aliceKey, 'bob', bobKey);
    const b = safetyNumber('bob', bobKey, 'alice', aliceKey);
    expect(a).toMatch(/^\d{60}$/);
    expect(a).toBe(b);
  });

  it('changing either key changes the number', () => {
    const base = safetyNumber('alice', aliceKey, 'bob', bobKey);
    expect(safetyNumber('alice', carolKey, 'bob', bobKey)).not.toBe(base);
    expect(safetyNumber('alice', aliceKey, 'bob', carolKey)).not.toBe(base);
  });

  it('formats as 12 groups of 5 digits', () => {
    const f = formatSafetyNumber(safetyNumber('alice', aliceKey, 'bob', bobKey));
    const groups = f.split(' ');
    expect(groups).toHaveLength(12);
    for (const g of groups) expect(g).toMatch(/^\d{5}$/);
  });

  it('derives digits from sha512 iteration as specified', () => {
    const key = new Uint8Array(32).fill(7);
    let h = sha512(concat(Uint8Array.of(0, 0), key, utf8('alice')));
    for (let i = 0; i < 5199; i++) h = sha512(concat(h, key));
    let digits = '';
    for (let c = 0; c < 6; c++) {
      let v = 0n;
      for (let i = 0; i < 5; i++) v = (v << 8n) | BigInt(h[c * 5 + i]!);
      digits += (v % 100000n).toString().padStart(5, '0');
    }
    const other = safetyNumber('bob', bobKey, 'alice', key);
    expect(other).toContain(digits);
    expect(safetyNumber('alice', key, 'bob', bobKey)).toContain(digits);
  });

  it('rejects malformed inputs with bad_length', () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as CryptoError).code;
      }
      return undefined;
    };
    expect(code(() => safetyNumber('alice', randomBytes(31), 'bob', bobKey))).toBe('bad_length');
    expect(code(() => safetyNumber('alice', aliceKey, 'bob', randomBytes(33)))).toBe('bad_length');
    expect(code(() => safetyNumber('', aliceKey, 'bob', bobKey))).toBe('bad_length');
    expect(code(() => safetyNumber('alice', aliceKey, 'x'.repeat(256), bobKey))).toBe('bad_length');
    expect(code(() => safetyNumber('al\ud800ice', aliceKey, 'bob', bobKey))).toBe('bad_length');
    expect(code(() => safetyQrPayload('alice', aliceKey, '', bobKey))).toBe('bad_length');
    expect(code(() => verifySafetyQr(new Uint8Array(65), 'alice', randomBytes(5), 'bob', bobKey))).toBe('bad_length');
  });
});

describe('safety QR', () => {
  const aliceQr = safetyQrPayload('alice', aliceKey, 'bob', bobKey);

  it('has version byte and 65 bytes', () => {
    expect(aliceQr).toHaveLength(65);
    expect(aliceQr[0]).toBe(1);
  });

  it("Alice's QR verifies on Bob's side only", () => {
    expect(verifySafetyQr(aliceQr, 'bob', bobKey, 'alice', aliceKey)).toBe(true);
    expect(verifySafetyQr(aliceQr, 'alice', aliceKey, 'bob', bobKey)).toBe(false);
    expect(verifySafetyQr(aliceQr, 'carol', carolKey, 'alice', aliceKey)).toBe(false);
    expect(verifySafetyQr(aliceQr, 'bob', bobKey, 'carol', carolKey)).toBe(false);
  });

  it('a QR built with a swapped key returns false', () => {
    const bad = safetyQrPayload('alice', carolKey, 'bob', bobKey);
    expect(verifySafetyQr(bad, 'bob', bobKey, 'alice', aliceKey)).toBe(false);
  });

  it('truncated, oversized or wrong-version QR returns false without throwing', () => {
    expect(verifySafetyQr(aliceQr.slice(0, 64), 'bob', bobKey, 'alice', aliceKey)).toBe(false);
    expect(verifySafetyQr(concat(aliceQr, Uint8Array.of(0)), 'bob', bobKey, 'alice', aliceKey)).toBe(false);
    expect(verifySafetyQr(new Uint8Array(0), 'bob', bobKey, 'alice', aliceKey)).toBe(false);
    const v2 = aliceQr.slice();
    v2[0] = 2;
    expect(verifySafetyQr(v2, 'bob', bobKey, 'alice', aliceKey)).toBe(false);
  });
});
