import { describe, expect, it } from 'vitest';
import { randomBytes } from '@orbit/crypto';
import {
  decryptTotpSecret,
  deriveServerKeys,
  encryptTotpSecret,
  fakeSalt,
  recoveryVerifier,
  retiredNameHmac,
} from '../src/secrets';

const master = new Uint8Array(32).fill(1);

describe('deriveServerKeys', () => {
  it('is deterministic and yields four distinct 32-byte keys', () => {
    const a = deriveServerKeys(master);
    const b = deriveServerKeys(master);
    expect(a).toEqual(b);
    const all = [a.fakeSalt, a.pow, a.retiredName, a.totp];
    for (const k of all) expect(k.length).toBe(32);
    expect(new Set(all.map((k) => Buffer.from(k).toString('hex'))).size).toBe(4);
  });
});

describe('fakeSalt', () => {
  const keys = deriveServerKeys(master);
  it('is 16 bytes, stable, per-username and per-master-key', () => {
    const s = fakeSalt(keys, 'alice');
    expect(s.length).toBe(16);
    expect(fakeSalt(keys, 'alice')).toEqual(s);
    expect(fakeSalt(keys, 'bob')).not.toEqual(s);
    expect(fakeSalt(deriveServerKeys(new Uint8Array(32).fill(2)), 'alice')).not.toEqual(s);
  });
});

describe('retiredNameHmac', () => {
  const keys = deriveServerKeys(master);
  it('is 32 bytes, stable and per-username', () => {
    const h = retiredNameHmac(keys, 'alice');
    expect(h.length).toBe(32);
    expect(retiredNameHmac(keys, 'alice')).toEqual(h);
    expect(retiredNameHmac(keys, 'bob')).not.toEqual(h);
  });
});

describe('TOTP secret encryption', () => {
  const keys = deriveServerKeys(master);
  const secret = randomBytes(20);

  it('round-trips', () => {
    const box = encryptTotpSecret(keys, 'acct-1', secret);
    expect(decryptTotpSecret(keys, 'acct-1', box)).toEqual(secret);
  });

  it('rejects another account id', () => {
    const box = encryptTotpSecret(keys, 'acct-1', secret);
    expect(() => decryptTotpSecret(keys, 'acct-2', box)).toThrow();
  });

  it('rejects a flipped byte', () => {
    const box = encryptTotpSecret(keys, 'acct-1', secret);
    box[box.length - 1] = (box[box.length - 1] ?? 0) ^ 1;
    expect(() => decryptTotpSecret(keys, 'acct-1', box)).toThrow();
  });
});

describe('recoveryVerifier', () => {
  it('is 32 bytes, deterministic and input-sensitive', () => {
    const k = randomBytes(32);
    const v = recoveryVerifier(k);
    expect(v.length).toBe(32);
    expect(recoveryVerifier(k)).toEqual(v);
    const flipped = k.slice();
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(recoveryVerifier(flipped)).not.toEqual(v);
  });
});
