import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import { toBase64Url } from '@orbit/crypto';
import { ConfigError, loadConfig } from '../src/config';

const key = toBase64Url(new Uint8Array(32).fill(7));
const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/orbit', ORBIT_MASTER_KEY: key };

describe('loadConfig', () => {
  it('applies defaults for a minimal valid environment', () => {
    const c = loadConfig(base);
    expect(c.databaseUrl).toBe(base.DATABASE_URL);
    expect(c.masterKey).toEqual(new Uint8Array(32).fill(7));
    expect(c.port).toBe(8080);
    expect(c.corsOrigins).toEqual([]);
    expect(c.trustProxy).toBe(false);
    expect(c.powDifficultyBits).toBe(20);
    expect(c.powTtlMs).toBe(300000);
    expect(c.pendingTtlMs).toBe(3600000);
    expect(c.limits).toEqual({
      signupPerHour: 5,
      failuresPerUsernamePerHour: 10,
      failuresPerIpPerHour: 30,
      saltPerIpPerMinute: 60,
    });
    expect(c.hash).toEqual({
      opsLimit: 2,
      memLimitBytes: 19922944,
      workers: Math.min(4, cpus().length),
      queueMax: 64,
    });
  });

  it('reads overrides', () => {
    const c = loadConfig({
      ...base,
      PORT: '9090',
      ORBIT_TRUST_PROXY: 'true',
      ORBIT_POW_DIFFICULTY_BITS: '8',
      ORBIT_HASH_WORKERS: '2',
      ORBIT_LIMIT_SIGNUP_PER_HOUR: '1',
    });
    expect(c.port).toBe(9090);
    expect(c.trustProxy).toBe(true);
    expect(c.powDifficultyBits).toBe(8);
    expect(c.hash.workers).toBe(2);
    expect(c.limits.signupPerHour).toBe(1);
    expect(loadConfig({ ...base, ORBIT_TRUST_PROXY: '1' }).trustProxy).toBe(true);
  });

  it('splits and trims CORS origins', () => {
    const c = loadConfig({ ...base, ORBIT_CORS_ORIGINS: 'https://a.example, https://b.example' });
    expect(c.corsOrigins).toEqual(['https://a.example', 'https://b.example']);
  });

  it.each([
    ['no DATABASE_URL', { ORBIT_MASTER_KEY: key }],
    ['malformed DATABASE_URL', { ...base, DATABASE_URL: 'not a url' }],
    ['no master key', { DATABASE_URL: base.DATABASE_URL }],
    ['31-byte master key', { ...base, ORBIT_MASTER_KEY: toBase64Url(new Uint8Array(31)) }],
    ['33-byte master key', { ...base, ORBIT_MASTER_KEY: toBase64Url(new Uint8Array(33)) }],
    ['non-base64url master key', { ...base, ORBIT_MASTER_KEY: '!!!not base64!!!' }],
    ['non-numeric PORT', { ...base, PORT: 'abc' }],
    ['out-of-range PORT', { ...base, PORT: '70000' }],
    ['difficulty 300', { ...base, ORBIT_POW_DIFFICULTY_BITS: '300' }],
  ])('throws ConfigError for %s', (_name, env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
  });

  it('does not echo the master key in the error message', () => {
    const bad = toBase64Url(new Uint8Array(31).fill(9));
    try {
      loadConfig({ ...base, ORBIT_MASTER_KEY: bad });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain(bad);
    }
  });
});
