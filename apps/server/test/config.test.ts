import { availableParallelism } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { toBase64Url } from '@orbit/crypto';
import { ConfigError, defaultHashWorkers, loadConfig } from '../src/config';

const key = toBase64Url(new Uint8Array(32).fill(7));
const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/orbit', ORBIT_MASTER_KEY: key, ORBIT_BLOB_DIR: '/var/orbit/blobs' };

describe('loadConfig', () => {
  it('applies defaults for a minimal valid environment', () => {
    const c = loadConfig(base);
    expect(c.databaseUrl).toBe(base.DATABASE_URL);
    expect(c.masterKey).toEqual(new Uint8Array(32).fill(7));
    expect(c.port).toBe(8080);
    expect(c.corsOrigins).toEqual([]);
    expect(c.trustProxy).toBe(0);
    expect(c.powDifficultyBits).toBe(20);
    expect(c.powTtlMs).toBe(300000);
    expect(c.pendingTtlMs).toBe(3600000);
    expect(c.unlistedDeviceTtlMs).toBe(3600000);
    expect(c.limits).toEqual({
      signupPerHour: 5,
      failuresPerUsernamePerHour: 10,
      failuresPerIpPerHour: 30,
      saltPerIpPerMinute: 60,
      bundlesPerAccountPerHour: 60,
      bundleTargetsPerAccountPerHour: 30,
      bundlesPerIpPerHour: 300,
      sendsPerAccountPerMinute: 120,
      sendRecipientsPerAccountPerHour: 50,
      sendTargetsPerAccountPerDay: 20,
      linkPerAccountPerHour: 30,
      deliveryTokenPerAccountPerHour: 10,
      sealedSendsPerIpPerHour: 600,
      sealedBundlesPerIpPerHour: 120,
      sealedSendsPerRecipientPerHour: 1000,
      blobUploadsPerAccountPerHour: 60,
      blobBytesPerAccountPerDay: 524_288_000,
      blobDownloadsPerIpPerHour: 2000,
    });
    expect(c.blobs).toEqual({ kind: 'disk', dir: '/var/orbit/blobs' });
    expect(c.queueMaxPerDevice).toBe(5000);
    expect(c.ws).toEqual({ ackWindow: 100, authTimeoutMs: 5000, pingIntervalMs: 30000 });
    expect(c.hash).toEqual({
      opsLimit: 2,
      memLimitBytes: 19922944,
      workers: Math.max(1, Math.min(4, availableParallelism())),
      queueMax: 64,
    });
  });

  it('reads overrides', () => {
    const c = loadConfig({
      ...base,
      PORT: '9090',
      ORBIT_TRUST_PROXY: '2',
      ORBIT_POW_DIFFICULTY_BITS: '8',
      ORBIT_HASH_WORKERS: '2',
      ORBIT_LIMIT_SIGNUP_PER_HOUR: '1',
      ORBIT_UNLISTED_DEVICE_TTL_MS: '120000',
    });
    expect(c.port).toBe(9090);
    expect(c.trustProxy).toBe(2);
    expect(c.powDifficultyBits).toBe(8);
    expect(c.hash.workers).toBe(2);
    expect(c.limits.signupPerHour).toBe(1);
    expect(c.unlistedDeviceTtlMs).toBe(120000);
  });

  it('reads the relay overrides', () => {
    const c = loadConfig({
      ...base,
      ORBIT_LIMIT_BUNDLES_PER_ACCOUNT_PER_HOUR: '11',
      ORBIT_LIMIT_BUNDLE_TARGETS_PER_ACCOUNT_PER_HOUR: '12',
      ORBIT_LIMIT_BUNDLES_PER_IP_PER_HOUR: '13',
      ORBIT_LIMIT_SENDS_PER_ACCOUNT_PER_MINUTE: '14',
      ORBIT_LIMIT_SEND_RECIPIENTS_PER_ACCOUNT_PER_HOUR: '15',
      ORBIT_LIMIT_LINK_PER_ACCOUNT_PER_HOUR: '20',
      ORBIT_LIMIT_DELIVERY_TOKEN_PER_ACCOUNT_PER_HOUR: '21',
      ORBIT_QUEUE_MAX_PER_DEVICE: '16',
      ORBIT_WS_ACK_WINDOW: '1000',
      ORBIT_WS_AUTH_TIMEOUT_MS: '18',
      ORBIT_WS_PING_INTERVAL_MS: '19',
    });
    expect(c.limits.bundlesPerAccountPerHour).toBe(11);
    expect(c.limits.bundleTargetsPerAccountPerHour).toBe(12);
    expect(c.limits.bundlesPerIpPerHour).toBe(13);
    expect(c.limits.sendsPerAccountPerMinute).toBe(14);
    expect(c.limits.sendRecipientsPerAccountPerHour).toBe(15);
    expect(c.limits.linkPerAccountPerHour).toBe(20);
    expect(c.limits.deliveryTokenPerAccountPerHour).toBe(21);
    expect(c.queueMaxPerDevice).toBe(16);
    expect(c.ws).toEqual({ ackWindow: 1000, authTimeoutMs: 18, pingIntervalMs: 19 });
  });

  describe.each([
    'ORBIT_LIMIT_BUNDLES_PER_ACCOUNT_PER_HOUR',
    'ORBIT_LIMIT_BUNDLE_TARGETS_PER_ACCOUNT_PER_HOUR',
    'ORBIT_LIMIT_BUNDLES_PER_IP_PER_HOUR',
    'ORBIT_LIMIT_SENDS_PER_ACCOUNT_PER_MINUTE',
    'ORBIT_LIMIT_SEND_RECIPIENTS_PER_ACCOUNT_PER_HOUR',
    'ORBIT_LIMIT_LINK_PER_ACCOUNT_PER_HOUR',
    'ORBIT_LIMIT_DELIVERY_TOKEN_PER_ACCOUNT_PER_HOUR',
    'ORBIT_QUEUE_MAX_PER_DEVICE',
    'ORBIT_WS_ACK_WINDOW',
    'ORBIT_WS_AUTH_TIMEOUT_MS',
    'ORBIT_WS_PING_INTERVAL_MS',
  ])('%s', (name) => {
    it.each(['0', '-1', '1.5', 'abc'])('rejects %j with a ConfigError naming the variable', (raw) => {
      expect(() => loadConfig({ ...base, [name]: raw })).toThrow(ConfigError);
      expect(() => loadConfig({ ...base, [name]: raw })).toThrow(name);
    });
  });

  it('rejects an ORBIT_WS_ACK_WINDOW above 1000', () => {
    expect(() => loadConfig({ ...base, ORBIT_WS_ACK_WINDOW: '1001' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, ORBIT_WS_ACK_WINDOW: '1001' })).toThrow(/ORBIT_WS_ACK_WINDOW/);
  });

  it.each([
    [undefined, 0],
    ['', 0],
    ['0', 0],
    ['false', 0],
    ['1', 1],
    ['8', 8],
  ])('reads ORBIT_TRUST_PROXY=%j as %d trusted hops', (raw, hops) => {
    expect(loadConfig({ ...base, ORBIT_TRUST_PROXY: raw }).trustProxy).toBe(hops);
  });

  it.each(['true', 'TRUE', 'yes', 'FALSE', '-1', '1.5', '9', '01', ' 1', '1e0'])(
    'rejects ORBIT_TRUST_PROXY=%j with a ConfigError naming the variable',
    (raw) => {
      expect(() => loadConfig({ ...base, ORBIT_TRUST_PROXY: raw })).toThrow(ConfigError);
      expect(() => loadConfig({ ...base, ORBIT_TRUST_PROXY: raw })).toThrow(/ORBIT_TRUST_PROXY/);
    },
  );

  it('defaults to between one and four hash workers, even when the CPU count reads as 0', () => {
    expect(defaultHashWorkers(0)).toBe(1);
    expect(defaultHashWorkers(1)).toBe(1);
    expect(defaultHashWorkers(3)).toBe(3);
    expect(defaultHashWorkers(64)).toBe(4);
  });

  it('reads ORBIT_WEB_DIR, null when unset or empty', () => {
    expect(loadConfig(base).webDir).toBeNull();
    expect(loadConfig({ ...base, ORBIT_WEB_DIR: '' }).webDir).toBeNull();
    expect(loadConfig({ ...base, ORBIT_WEB_DIR: '/app/web' }).webDir).toBe('/app/web');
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

  it('reports a malformed master key as such when libsodium is initialised', () => {
    expect(() => loadConfig({ ...base, ORBIT_MASTER_KEY: '!!!not base64!!!' })).toThrow(
      'ORBIT_MASTER_KEY must be base64url',
    );
  });

  it('names uninitialised libsodium instead of blaming the key', async () => {
    vi.resetModules();
    const fresh = await import('../src/config');
    const freshCrypto = await import('@orbit/crypto');
    // toBase64Url needs libsodium too, so use a literal: 32 bytes of 0x07 in base64url.
    const literal = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc';
    let err: unknown;
    try {
      fresh.loadConfig({ ...base, ORBIT_MASTER_KEY: literal });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(fresh.ConfigError);
    const msg = (err as Error).message;
    expect(msg).toMatch(/not initialised/);
    expect(msg).toMatch(/initCrypto/);
    expect(msg).not.toMatch(/base64url/);
    // Once initialised, the same key loads.
    await freshCrypto.initCrypto();
    expect(fresh.loadConfig({ ...base, ORBIT_MASTER_KEY: literal }).masterKey).toEqual(new Uint8Array(32).fill(7));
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

describe('blob store config', () => {
  const { ORBIT_BLOB_DIR: _dir, ...noDir } = base;
  const s3 = {
    ...noDir,
    ORBIT_BLOB_STORE: 's3',
    ORBIT_S3_ENDPOINT: 'https://s3.example.com',
    ORBIT_S3_BUCKET: 'orbit',
    ORBIT_S3_ACCESS_KEY_ID: 'AKID',
    ORBIT_S3_SECRET_ACCESS_KEY: 'secret',
  };

  it('defaults to disk and reads the limits', () => {
    expect(loadConfig(base).blobs).toEqual({ kind: 'disk', dir: '/var/orbit/blobs' });
    const c = loadConfig({
      ...base,
      ORBIT_LIMIT_BLOB_UPLOADS_PER_ACCOUNT_PER_HOUR: '1',
      ORBIT_LIMIT_BLOB_BYTES_PER_ACCOUNT_PER_DAY: '2',
      ORBIT_LIMIT_BLOB_DOWNLOADS_PER_IP_PER_HOUR: '3',
    });
    expect([
      c.limits.blobUploadsPerAccountPerHour,
      c.limits.blobBytesPerAccountPerDay,
      c.limits.blobDownloadsPerIpPerHour,
    ]).toEqual([1, 2, 3]);
  });

  it('requires ORBIT_BLOB_DIR for disk', () => {
    expect(() => loadConfig(noDir)).toThrow(/ORBIT_BLOB_DIR/);
    expect(() => loadConfig({ ...noDir, ORBIT_BLOB_STORE: 'disk' })).toThrow(ConfigError);
  });

  it('reads s3 with the default region', () => {
    expect(loadConfig(s3).blobs).toEqual({
      kind: 's3',
      endpoint: 'https://s3.example.com',
      bucket: 'orbit',
      region: 'us-east-1',
      accessKeyId: 'AKID',
      secretAccessKey: 'secret',
    });
    const eu = loadConfig({ ...s3, ORBIT_S3_REGION: 'eu-west-1' }).blobs;
    expect(eu.kind === 's3' && eu.region).toBe('eu-west-1');
  });

  it.each(['ORBIT_S3_ENDPOINT', 'ORBIT_S3_BUCKET', 'ORBIT_S3_ACCESS_KEY_ID', 'ORBIT_S3_SECRET_ACCESS_KEY'])(
    'names %s when it is missing for s3',
    (name) => {
      const env: Record<string, string | undefined> = { ...s3 };
      delete env[name];
      expect(() => loadConfig(env)).toThrow(ConfigError);
      expect(() => loadConfig(env)).toThrow(name);
    },
  );

  it('rejects an unknown store', () => {
    expect(() => loadConfig({ ...base, ORBIT_BLOB_STORE: 'ftp' })).toThrow(/ORBIT_BLOB_STORE/);
  });
});
