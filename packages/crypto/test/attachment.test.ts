import { describe, expect, it } from 'vitest';
import {
  MAX_ATTACHMENT_BYTES,
  aeadEncrypt,
  concat,
  decryptAttachment,
  encryptAttachment,
  paddedSize,
  randomBytes,
  sha256,
  u32be,
  utf8,
} from '../src/index';

const code = (c: string) => expect.objectContaining({ code: c });
const AD = utf8('Orbit_Attachment_v1');

/** Wraps an arbitrary padded body the same way encryptAttachment does, with a matching digest. */
function craft(key: Uint8Array, body: Uint8Array, version = 0x01) {
  const ciphertext = concat(Uint8Array.of(version), aeadEncrypt(key, body, AD));
  return { ciphertext, digest: sha256(ciphertext) };
}

describe('paddedSize', () => {
  it('has a floor of 541', () => {
    for (const n of [0, 1, 100, 540, 541]) expect(paddedSize(n)).toBe(541);
  });

  it('is never less than n (sampled)', () => {
    for (let n = 1; n <= 1_000_000; n += 997) expect(paddedSize(n)).toBeGreaterThanOrEqual(n);
  });

  it('holds exactly at bucket boundaries', () => {
    let m = 542;
    for (let i = 0; i < 60; i++) {
      const b = paddedSize(m);
      expect(b).toBeGreaterThanOrEqual(m);
      expect(paddedSize(b)).toBeGreaterThanOrEqual(b);
      expect(paddedSize(b + 1)).toBeGreaterThanOrEqual(b + 1);
      expect(paddedSize(b + 1)).toBeGreaterThan(b);
      m = b + 1;
    }
  });

  it('rejects non-integers and negatives', () => {
    for (const n of [-1, 1.5, NaN, Infinity, 2 ** 53]) {
      expect(() => paddedSize(n)).toThrow(code('bad_length'));
    }
  });
});

describe('attachments', () => {
  it('round-trips at several sizes', () => {
    for (const n of [0, 1, 1000, 537, 538, 100_000, 1024 * 1024]) {
      const pt = randomBytes(n);
      const { ciphertext, key, digest } = encryptAttachment(pt);
      expect(key.length).toBe(32);
      expect(digest).toEqual(sha256(ciphertext));
      expect(decryptAttachment(ciphertext, key, digest)).toEqual(pt);
    }
  });

  it('starts with version byte 0x01', () => {
    expect(encryptAttachment(randomBytes(10)).ciphertext[0]).toBe(0x01);
  });

  it('hides small length differences', () => {
    const a = encryptAttachment(randomBytes(1000)).ciphertext;
    const b = encryptAttachment(randomBytes(1010)).ciphertext;
    expect(a.length).toBe(b.length);
  });

  it('uses fresh keys and does not mutate input', () => {
    const pt = randomBytes(50);
    const copy = pt.slice();
    const a = encryptAttachment(pt);
    const b = encryptAttachment(pt);
    expect(pt).toEqual(copy);
    expect(a.key).not.toEqual(b.key);
  });

  it('rejects a wrong digest', () => {
    const { ciphertext, key, digest } = encryptAttachment(randomBytes(100));
    const bad = digest.slice();
    bad[0]! ^= 1;
    expect(() => decryptAttachment(ciphertext, key, bad)).toThrow(code('digest_mismatch'));
    expect(() => decryptAttachment(ciphertext, key, digest.subarray(0, 31))).toThrow(code('digest_mismatch'));
  });

  it('rejects a wrong key', () => {
    const { ciphertext, digest } = encryptAttachment(randomBytes(100));
    expect(() => decryptAttachment(ciphertext, randomBytes(32), digest)).toThrow(code('decrypt_failed'));
  });

  it('rejects a 31-byte key', () => {
    const { ciphertext, digest } = encryptAttachment(randomBytes(100));
    expect(() => decryptAttachment(ciphertext, randomBytes(31), digest)).toThrow(code('bad_length'));
  });

  it('rejects a wrong version with a matching digest', () => {
    const key = randomBytes(32);
    const { ciphertext, digest } = craft(key, concat(u32be(0), new Uint8Array(537)), 0x02);
    expect(() => decryptAttachment(ciphertext, key, digest)).toThrow(code('bad_version'));
  });

  it('rejects empty and tiny ciphertexts', () => {
    const key = randomBytes(32);
    for (const ct of [new Uint8Array(0), Uint8Array.of(1), Uint8Array.of(1, 2, 3)]) {
      expect(() => decryptAttachment(ct, key, sha256(ct))).toThrow(code('decrypt_failed'));
    }
  });

  it('rejects a tampered ciphertext with its digest recomputed', () => {
    const { ciphertext, key } = encryptAttachment(randomBytes(100));
    const t = ciphertext.slice();
    t[t.length - 1]! ^= 1;
    expect(() => decryptAttachment(t, key, sha256(t))).toThrow(code('decrypt_failed'));
  });

  it('rejects a length prefix larger than the body', () => {
    const key = randomBytes(32);
    const body = concat(u32be(538), new Uint8Array(537));
    const { ciphertext, digest } = craft(key, body);
    expect(() => decryptAttachment(ciphertext, key, digest)).toThrow(code('bad_length'));
  });

  it('rejects a padded body shorter than 4 bytes', () => {
    const key = randomBytes(32);
    const { ciphertext, digest } = craft(key, new Uint8Array(3));
    expect(() => decryptAttachment(ciphertext, key, digest)).toThrow(code('bad_length'));
  });

  it('rejects plaintext over the limit before allocating', () => {
    const big = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
    expect(() => encryptAttachment(big)).toThrow(code('too_large'));
  });
});
