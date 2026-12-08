import { describe, expect, it } from 'vitest';
import {
  decryptBackup,
  decryptProfile,
  deriveDeliveryToken,
  derivePasswordAuthKey,
  deriveRecoveryKeys,
  encryptBackup,
  encryptProfile,
  generateProfileKey,
  generateRecoveryCode,
  normalizeRecoveryCode,
  randomBytes,
  utf8,
} from '../src/index';

const code = (c: string) => expect.objectContaining({ code: c });

describe('recovery code', () => {
  it('generates well-formed, distinct codes', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const c = generateRecoveryCode();
      expect(c).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){5}[0-9A-HJKMNP-TV-Z]{4}$/);
      seen.add(c);
    }
    expect(seen.size).toBe(50);
  });

  it('normalizes human input', () => {
    const c = generateRecoveryCode();
    const n = c.replaceAll('-', '');
    for (const v of [
      c.toLowerCase(),
      ` ${n.slice(0, 7)} ${n.slice(7)} `,
      c.replaceAll('-', '--'),
      n.replaceAll('0', 'O').replaceAll('1', 'l'),
    ])
      expect(normalizeRecoveryCode(v)).toBe(n);
    for (const bad of [n.slice(1), n + 'A', n.slice(1) + 'U', ''])
      expect(() => normalizeRecoveryCode(bad)).toThrowError(code('invalid_recovery_code'));
  });

  it('derives distinct auth and backup keys, stable across formatting', () => {
    const c = generateRecoveryCode();
    const a = deriveRecoveryKeys(c);
    expect(a.recoveryAuthKey).toHaveLength(32);
    expect(a.backupKey).toHaveLength(32);
    expect(a.recoveryAuthKey).not.toEqual(a.backupKey);
    expect(deriveRecoveryKeys(c.toLowerCase().replaceAll('-', ' '))).toEqual(a);
    expect(deriveRecoveryKeys(generateRecoveryCode())).not.toEqual(a);
    expect(() => deriveRecoveryKeys('nope')).toThrowError(code('invalid_recovery_code'));
  });

  it('wrong but well-formed code cannot open the backup', () => {
    const { backupKey } = deriveRecoveryKeys(generateRecoveryCode());
    const box = encryptBackup(backupKey, utf8('state'));
    expect(() => decryptBackup(deriveRecoveryKeys(generateRecoveryCode()).backupKey, box)).toThrowError(
      code('decrypt_failed'),
    );
  });
});

describe('password key', () => {
  it('is NFKC-normalized, salt-bound, 32 bytes', () => {
    const salt = randomBytes(16);
    const a = derivePasswordAuthKey('ﬁ', salt);
    expect(a).toHaveLength(32);
    expect(derivePasswordAuthKey('fi', salt)).toEqual(a);
    expect(derivePasswordAuthKey('fi', randomBytes(16))).not.toEqual(a);
  });

  it('rejects bad salt length and lone surrogates', () => {
    expect(() => derivePasswordAuthKey('pw', randomBytes(15))).toThrowError(code('bad_length'));
    expect(() => derivePasswordAuthKey('pw', randomBytes(17))).toThrowError(code('bad_length'));
    expect(() => derivePasswordAuthKey('a\uD800b', randomBytes(16))).toThrowError(code('bad_length'));
  });
});

describe('backup and profile boxes', () => {
  it('round-trips, with version byte 0x01 first, without mutating input', () => {
    const k = randomBytes(32);
    const pt = utf8('hello');
    const copy = pt.slice();
    const kCopy = k.slice();
    const b = encryptBackup(k, pt);
    const p = encryptProfile(k, pt);
    expect(b[0]).toBe(0x01);
    expect(p[0]).toBe(0x01);
    expect(decryptBackup(k, b)).toEqual(pt);
    expect(decryptProfile(k, p)).toEqual(pt);
    expect(pt).toEqual(copy);
    expect(k).toEqual(kCopy);
  });

  it('are not interchangeable', () => {
    const k = randomBytes(32);
    expect(() => decryptBackup(k, encryptProfile(k, utf8('x')))).toThrowError(code('decrypt_failed'));
    expect(() => decryptProfile(k, encryptBackup(k, utf8('x')))).toThrowError(code('decrypt_failed'));
  });

  it('rejects wrong version, empty and tampered boxes', () => {
    const k = randomBytes(32);
    const box = encryptProfile(k, utf8('x'));
    const wrong = box.slice();
    wrong[0] = 0x02;
    expect(() => decryptProfile(k, wrong)).toThrowError(code('bad_version'));
    expect(() => decryptBackup(k, new Uint8Array(0))).toThrowError(code('decrypt_failed'));
    const tampered = box.slice();
    tampered[tampered.length - 1]! ^= 1;
    expect(() => decryptProfile(k, tampered)).toThrowError(code('decrypt_failed'));
  });

  it('rejects keys that are not 32 bytes', () => {
    const short = randomBytes(31);
    const box = encryptBackup(randomBytes(32), utf8('x'));
    expect(() => encryptBackup(short, utf8('x'))).toThrowError(code('bad_length'));
    expect(() => decryptBackup(short, box)).toThrowError(code('bad_length'));
    expect(() => encryptProfile(short, utf8('x'))).toThrowError(code('bad_length'));
    expect(() => decryptProfile(short, box)).toThrowError(code('bad_length'));
    expect(() => deriveDeliveryToken(short)).toThrowError(code('bad_length'));
  });
});

describe('delivery token', () => {
  it('is 16 bytes and changes with the profile key', () => {
    const k = generateProfileKey();
    expect(k).toHaveLength(32);
    const t = deriveDeliveryToken(k);
    expect(t).toHaveLength(16);
    expect(deriveDeliveryToken(k)).toEqual(t);
    expect(deriveDeliveryToken(generateProfileKey())).not.toEqual(t);
  });
});
