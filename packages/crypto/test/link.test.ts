import { describe, expect, it } from 'vitest';
import {
  CryptoError,
  RECOVERY_ALPHABET,
  formatLinkCode,
  generateLinkCode,
  linkRequestMac,
  normalizeLinkCode,
  openLinkBundle,
  sealLinkBundle,
  utf8,
  verifyLinkRequestMac,
  x25519KeyPair,
} from '../src';

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const pk = new Uint8Array(32).fill(9);

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof CryptoError ? e.code : 'other';
  }
  return undefined;
}

describe('link code', () => {
  it('generates 12 alphabet characters, all distinct across 200 calls', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const c = generateLinkCode();
      expect(c).toHaveLength(12);
      for (const ch of c) expect(RECOVERY_ALPHABET).toContain(ch);
      seen.add(c);
    }
    expect(seen.size).toBe(200);
  });

  it('normalises like the recovery code', () => {
    expect(normalizeLinkCode(' k7q2-m9xd 4trw ')).toBe('K7Q2M9XD4TRW');
    expect(normalizeLinkCode('O1I2L3ABCDEF')).toBe('011213ABCDEF');
  });

  it('rejects bad lengths and characters', () => {
    expect(codeOf(() => normalizeLinkCode('K7Q2M9XD4TR'))).toBe('invalid_link_code');
    expect(codeOf(() => normalizeLinkCode('K7Q2M9XD4TRWA'))).toBe('invalid_link_code');
    expect(codeOf(() => normalizeLinkCode('U7Q2M9XD4TRW'))).toBe('invalid_link_code');
  });

  it('formats as XXXX-XXXX-XXXX', () => {
    expect(formatLinkCode('K7Q2M9XD4TRW')).toBe('K7Q2-M9XD-4TRW');
  });
});

describe('link request MAC', () => {
  const code = '0123456789AB';
  it('verifies the same inputs and rejects any change', () => {
    const mac = linkRequestMac(code, 'alice', 7, pk);
    expect(mac).toHaveLength(32);
    expect(verifyLinkRequestMac(code, 'alice', 7, pk, mac)).toBe(true);
    expect(verifyLinkRequestMac('0123456789AC', 'alice', 7, pk, mac)).toBe(false);
    expect(verifyLinkRequestMac(code, 'alicf', 7, pk, mac)).toBe(false);
    expect(verifyLinkRequestMac(code, 'alice', 8, pk, mac)).toBe(false);
    expect(verifyLinkRequestMac(code, 'alice', 7, new Uint8Array(32).fill(8), mac)).toBe(false);
    expect(verifyLinkRequestMac(code, 'alice', 7, pk, mac.subarray(0, 31))).toBe(false);
  });

  it('accepts a formatted code', () => {
    const mac = linkRequestMac(code, 'alice', 7, pk);
    expect(verifyLinkRequestMac('0123-4567-89ab', 'alice', 7, pk, mac)).toBe(true);
  });

  it('matches the pinned vector', () => {
    expect(hex(linkRequestMac(code, 'alice', 7, pk))).toBe('b6897e2d7ae054500ad849da7e3bac3814a7e6310e910b3d71d8cf8a8469c479');
  });
});

describe('link bundle', () => {
  const code = '0123456789AB';
  const pt = utf8('the bundle');

  it('round-trips with the right code', () => {
    const r = x25519KeyPair();
    const box = sealLinkBundle(r.publicKey, code, pt);
    expect(openLinkBundle(r, code, box)).toEqual(pt);
  });

  it('fails with another code or another key pair', () => {
    const r = x25519KeyPair();
    const box = sealLinkBundle(r.publicKey, code, pt);
    expect(codeOf(() => openLinkBundle(r, '0123456789AC', box))).toBe('decrypt_failed');
    expect(codeOf(() => openLinkBundle(x25519KeyPair(), code, box))).toBe('decrypt_failed');
  });

  it('checks version and length', () => {
    const r = x25519KeyPair();
    const box = sealLinkBundle(r.publicKey, code, pt).slice();
    const bad = box.slice();
    bad[0] = 2;
    expect(codeOf(() => openLinkBundle(r, code, bad))).toBe('bad_version');
    expect(codeOf(() => openLinkBundle(r, code, new Uint8Array(72)))).toBe('decrypt_failed');
    expect(codeOf(() => openLinkBundle({ privateKey: r.privateKey, publicKey: new Uint8Array(31) }, code, box))).toBe(
      'bad_length',
    );
  });
});
