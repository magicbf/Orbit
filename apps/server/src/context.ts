import { createBlobStore, type BlobStore } from './blobs/store';
import type { Config } from './config';
import { Credentials } from './credentials';
import type { Pool } from './db';
import { InProcessNotifier, type DeliveryNotifier } from './delivery';
import type { PasswordHasher } from './hasher';
import { PowService } from './pow';
import { FailureGuard, SlidingWindowCounter } from './ratelimit';
import { deriveServerKeys, type ServerKeys } from './secrets';

export interface AppContext {
  config: Config;
  pool: Pool;
  keys: ServerKeys;
  now: () => number;
  hasher: PasswordHasher;
  credentials: Credentials;
  pow: PowService;
  failures: FailureGuard;
  signupLimiter: SlidingWindowCounter;
  saltLimiter: SlidingWindowCounter;
  bundleAccountLimiter: SlidingWindowCounter;
  bundleIpLimiter: SlidingWindowCounter;
  /** Distinct (caller, target) bundle pairs seen this hour; always `max: 1`, used with `bundleTargets`. */
  bundlePairs: SlidingWindowCounter;
  bundleTargets: SlidingWindowCounter;
  sendAccountLimiter: SlidingWindowCounter;
  /** Distinct (caller, recipient) send pairs seen this hour; always `max: 1`, used with `sendRecipients`. */
  sendPairs: SlidingWindowCounter;
  sendRecipients: SlidingWindowCounter;
  /** Distinct (caller, recipient) send pairs seen this day; always `max: 1`, used with `sendTargets`. */
  sendTargetPairs: SlidingWindowCounter;
  sendTargets: SlidingWindowCounter;
  linkAccountLimiter: SlidingWindowCounter;
  deliveryTokenLimiter: SlidingWindowCounter;
  sealedSendIpLimiter: SlidingWindowCounter;
  sealedBundleIpLimiter: SlidingWindowCounter;
  sealedRecipientLimiter: SlidingWindowCounter;
  blobUploadLimiter: SlidingWindowCounter;
  /** Upload volume per account per day, in whole MiB. */
  blobBytesLimiter: SlidingWindowCounter;
  blobDownloadLimiter: SlidingWindowCounter;
  notifier: DeliveryNotifier;
  blobs: BlobStore;
}

import type { WebApp } from './web';

export interface AppDeps {
  config: Config;
  pool: Pool;
  hasher: PasswordHasher;
  now?: () => number;
  logStream?: NodeJS.WritableStream;
  /** The built web app to serve on paths outside `/v1/` (ORBIT_WEB_DIR), if any. */
  web?: WebApp;
  notifier?: DeliveryNotifier;
  blobs?: BlobStore;
}

const MIB = 1024 * 1024;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Bound on distinct keys per limiter; a full map sweeps every key on insert, so keep it moderate. */
const MAX_KEYS = 10_000;

export function createContext(deps: AppDeps): AppContext {
  const { config, pool, hasher } = deps;
  const now = deps.now ?? Date.now;
  const keys = deriveServerKeys(config.masterKey);
  const { limits } = config;
  const counter = (max: number, windowMs: number): SlidingWindowCounter =>
    new SlidingWindowCounter({ max, windowMs, maxKeys: MAX_KEYS, now });
  return {
    config,
    pool,
    keys,
    now,
    hasher,
    credentials: new Credentials(hasher, {
      opsLimit: config.hash.opsLimit,
      memLimitBytes: config.hash.memLimitBytes,
    }),
    pow: new PowService({
      key: keys.pow,
      difficultyBits: config.powDifficultyBits,
      ttlMs: config.powTtlMs,
      now,
    }),
    failures: new FailureGuard(
      {
        perUsername: limits.failuresPerUsernamePerHour,
        perIp: limits.failuresPerIpPerHour,
        windowMs: HOUR_MS,
        maxKeys: MAX_KEYS,
      },
      now,
    ),
    signupLimiter: new SlidingWindowCounter({
      max: limits.signupPerHour,
      windowMs: HOUR_MS,
      maxKeys: MAX_KEYS,
      now,
    }),
    saltLimiter: new SlidingWindowCounter({
      max: limits.saltPerIpPerMinute,
      windowMs: MINUTE_MS,
      maxKeys: MAX_KEYS,
      now,
    }),
    bundleAccountLimiter: counter(limits.bundlesPerAccountPerHour, HOUR_MS),
    bundleIpLimiter: counter(limits.bundlesPerIpPerHour, HOUR_MS),
    bundlePairs: counter(1, HOUR_MS),
    bundleTargets: counter(limits.bundleTargetsPerAccountPerHour, HOUR_MS),
    sendAccountLimiter: counter(limits.sendsPerAccountPerMinute, MINUTE_MS),
    sendPairs: counter(1, HOUR_MS),
    sendRecipients: counter(limits.sendRecipientsPerAccountPerHour, HOUR_MS),
    sendTargetPairs: counter(1, DAY_MS),
    sendTargets: counter(limits.sendTargetsPerAccountPerDay, DAY_MS),
    linkAccountLimiter: counter(limits.linkPerAccountPerHour, HOUR_MS),
    deliveryTokenLimiter: counter(limits.deliveryTokenPerAccountPerHour, HOUR_MS),
    sealedSendIpLimiter: counter(limits.sealedSendsPerIpPerHour, HOUR_MS),
    sealedBundleIpLimiter: counter(limits.sealedBundlesPerIpPerHour, HOUR_MS),
    sealedRecipientLimiter: counter(limits.sealedSendsPerRecipientPerHour, HOUR_MS),
    blobUploadLimiter: counter(limits.blobUploadsPerAccountPerHour, HOUR_MS),
    blobBytesLimiter: counter(Math.max(1, Math.floor(limits.blobBytesPerAccountPerDay / MIB)), DAY_MS),
    blobDownloadLimiter: counter(limits.blobDownloadsPerIpPerHour, HOUR_MS),
    notifier: deps.notifier ?? new InProcessNotifier(),
    blobs: deps.blobs ?? createBlobStore(config.blobs),
  };
}
