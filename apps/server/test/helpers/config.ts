import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../src/config';

const MIB = 1024 * 1024;

/**
 * A complete `Config` for tests, built directly (no environment, no `loadConfig`).
 * Cheap hashing and an easy proof of work keep the suites fast.
 */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    databaseUrl: 'postgres://unused.invalid/orbit',
    masterKey: new Uint8Array(32).fill(7),
    port: 0,
    corsOrigins: [],
    webDir: null,
    trustProxy: 0,
    powDifficultyBits: 4,
    powTtlMs: 300000,
    pendingTtlMs: 3600000,
    unlistedDeviceTtlMs: 3600000,
    limits: {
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
    },
    blobs: { kind: 'disk', dir: mkdtempSync(join(tmpdir(), 'orbit-blobs-')) },
    queueMaxPerDevice: 5000,
    ws: { ackWindow: 100, authTimeoutMs: 300, pingIntervalMs: 200 },
    hash: { opsLimit: 1, memLimitBytes: 8 * MIB, workers: 1, queueMax: 64 },
    ...overrides,
  };
}
