import { describe, expect, it } from 'vitest';
import { randomBytes } from '@orbit/crypto';
import { Credentials } from '../src/credentials';
import { createInlineHasher, type PasswordHasher } from '../src/hasher';

const MIB = 1024 * 1024;
const params = { opsLimit: 1, memLimitBytes: 8 * MIB };

function counting(): { hasher: PasswordHasher; calls: () => number } {
  const inner = createInlineHasher();
  let n = 0;
  return {
    hasher: {
      hash: (...args) => {
        n += 1;
        return inner.hash(...args);
      },
    },
    calls: () => n,
  };
}

describe('Credentials', () => {
  it('verifies the right key and rejects a different one', async () => {
    const c = new Credentials(createInlineHasher(), params);
    const k = randomBytes(32);
    const row = await c.makeVerifier(k);
    expect(await c.check(row, k)).toBe(true);
    expect(await c.check(row, randomBytes(32))).toBe(false);
  });

  it('uses a fresh salt each time', async () => {
    const c = new Credentials(createInlineHasher(), params);
    const k = randomBytes(32);
    const a = await c.makeVerifier(k);
    const b = await c.makeVerifier(k);
    expect(a.kdf_salt.length).toBe(16);
    expect(a.password_verifier.length).toBe(32);
    expect(a.kdf_salt).not.toEqual(b.kdf_salt);
    expect(a.password_verifier).not.toEqual(b.password_verifier);
  });

  it('hashes exactly once for an unknown account and returns false', async () => {
    const { hasher, calls } = counting();
    const c = new Credentials(hasher, params);
    expect(await c.check(null, randomBytes(32))).toBe(false);
    expect(calls()).toBe(1);
  });

  it('hashes exactly once for a known account', async () => {
    const { hasher, calls } = counting();
    const c = new Credentials(hasher, params);
    const k = randomBytes(32);
    const row = await c.makeVerifier(k);
    const before = calls();
    await c.check(row, k);
    expect(calls() - before).toBe(1);
  });

  it('records the params and still verifies rows made with other params', async () => {
    const old = new Credentials(createInlineHasher(), { opsLimit: 2, memLimitBytes: 16 * MIB });
    const k = randomBytes(32);
    const row = await old.makeVerifier(k);
    expect(row.kdf_ops).toBe(2);
    expect(row.kdf_mem).toBe(16 * MIB);
    const current = new Credentials(createInlineHasher(), params);
    expect(await current.check(row, k)).toBe(true);
    expect((await current.makeVerifier(k)).kdf_ops).toBe(1);
    expect((await current.makeVerifier(k)).kdf_mem).toBe(8 * MIB);
  });
});
