import { availableParallelism } from 'node:os';
import { CryptoError, fromBase64Url } from '@orbit/crypto';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface Config {
  databaseUrl: string;
  masterKey: Uint8Array;
  port: number;
  corsOrigins: string[];
  /** ORBIT_WEB_DIR: the built web app to serve on paths outside `/v1/`; null serves only the API. */
  webDir: string | null;
  /**
   * Reverse proxies in front of the server that append to `X-Forwarded-For`. The client address
   * is the entry this many hops from the right; 0 means the socket address.
   */
  trustProxy: number;
  powDifficultyBits: number;
  powTtlMs: number;
  pendingTtlMs: number;
  /** How long a device may stay out of its account's signed device list before the sweep deletes it. */
  unlistedDeviceTtlMs: number;
  limits: {
    signupPerHour: number;
    failuresPerUsernamePerHour: number;
    failuresPerIpPerHour: number;
    saltPerIpPerMinute: number;
    bundlesPerAccountPerHour: number;
    bundleTargetsPerAccountPerHour: number;
    bundlesPerIpPerHour: number;
    sendsPerAccountPerMinute: number;
    sendRecipientsPerAccountPerHour: number;
    sendTargetsPerAccountPerDay: number;
    linkPerAccountPerHour: number;
    deliveryTokenPerAccountPerHour: number;
    sealedSendsPerIpPerHour: number;
    sealedBundlesPerIpPerHour: number;
    sealedSendsPerRecipientPerHour: number;
    blobUploadsPerAccountPerHour: number;
    blobBytesPerAccountPerDay: number;
    blobDownloadsPerIpPerHour: number;
  };
  blobs:
    | { kind: 'disk'; dir: string }
    | { kind: 's3'; endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string };
  /** Most envelopes queued for one device; a send that would exceed it is `queue_full`. */
  queueMaxPerDevice: number;
  /** `closeTimeoutMs` is not configurable from the environment; tests lower it. */
  ws: { ackWindow: number; authTimeoutMs: number; pingIntervalMs: number; closeTimeoutMs?: number };
  hash: { opsLimit: number; memLimitBytes: number; workers: number; queueMax: number };
}

type Env = Record<string, string | undefined>;

/**
 * Parses an optional non-negative integer variable; unset or empty yields the default. The
 * default goes through the same range check, so a computed default cannot slip outside it.
 */
function intVar(env: Env, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  let n: number;
  if (raw === undefined || raw === '') {
    n = def;
  } else {
    if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be an integer`);
    n = Number(raw);
  }
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}`);
  }
  return n;
}

const MAX_PROXY_HOPS = 8;

/**
 * `ORBIT_TRUST_PROXY`: unset, empty, `0` or `false` is off; `1` … `8` is the number of trusted
 * proxy hops. Anything else (including `true`, which would trust every hop and so let a client
 * pick its own address) is a ConfigError.
 */
function parseTrustProxy(raw: string | undefined): number {
  if (raw === undefined || raw === '' || raw === '0' || raw === 'false') return 0;
  if (/^[1-9]$/.test(raw) && Number(raw) <= MAX_PROXY_HOPS) return Number(raw);
  throw new ConfigError(`ORBIT_TRUST_PROXY must be 0, false or a proxy hop count from 1 to ${MAX_PROXY_HOPS}`);
}

function required(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v === '') throw new ConfigError(`${name} is required`);
  return v;
}

function parseBlobs(env: Env): Config['blobs'] {
  const kind = env['ORBIT_BLOB_STORE'] || 'disk';
  if (kind === 'disk') return { kind, dir: required(env, 'ORBIT_BLOB_DIR') };
  if (kind === 's3') {
    return {
      kind,
      endpoint: required(env, 'ORBIT_S3_ENDPOINT'),
      bucket: required(env, 'ORBIT_S3_BUCKET'),
      region: env['ORBIT_S3_REGION'] || 'us-east-1',
      accessKeyId: required(env, 'ORBIT_S3_ACCESS_KEY_ID'),
      secretAccessKey: required(env, 'ORBIT_S3_SECRET_ACCESS_KEY'),
    };
  }
  throw new ConfigError('ORBIT_BLOB_STORE must be disk or s3');
}

/** Default hashing pool size: the available parallelism, capped at 4, and never below 1. */
export function defaultHashWorkers(parallelism: number): number {
  return Math.max(1, Math.min(4, parallelism));
}

function parseMasterKey(raw: string | undefined): Uint8Array {
  if (raw === undefined || raw === '') throw new ConfigError('ORBIT_MASTER_KEY is required');
  let key: Uint8Array;
  try {
    key = fromBase64Url(raw);
  } catch (e) {
    if (e instanceof CryptoError && e.code === 'not_initialized') {
      throw new ConfigError('libsodium (@orbit/crypto) is not initialised; await initCrypto() before loadConfig()');
    }
    throw new ConfigError('ORBIT_MASTER_KEY must be base64url');
  }
  if (key.length !== 32) throw new ConfigError('ORBIT_MASTER_KEY must decode to 32 bytes');
  return key;
}

function parseDatabaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw === '') throw new ConfigError('DATABASE_URL is required');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('DATABASE_URL is malformed');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new ConfigError('DATABASE_URL must be a postgres:// URL');
  }
  return raw;
}

/** Loads and validates configuration. Requires libsodium to be initialised (initCrypto). */
export function loadConfig(env: Env): Config {
  const origins = (env['ORBIT_CORS_ORIGINS'] ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
  const INT_MAX = 0x7fffffff;
  return {
    databaseUrl: parseDatabaseUrl(env['DATABASE_URL']),
    masterKey: parseMasterKey(env['ORBIT_MASTER_KEY']),
    port: intVar(env, 'PORT', 8080, 1, 65535),
    corsOrigins: origins,
    webDir: env['ORBIT_WEB_DIR'] || null,
    trustProxy: parseTrustProxy(env['ORBIT_TRUST_PROXY']),
    powDifficultyBits: intVar(env, 'ORBIT_POW_DIFFICULTY_BITS', 20, 0, 256),
    powTtlMs: intVar(env, 'ORBIT_POW_TTL_MS', 300000, 1, INT_MAX),
    pendingTtlMs: intVar(env, 'ORBIT_PENDING_TTL_MS', 3600000, 1, INT_MAX),
    unlistedDeviceTtlMs: intVar(env, 'ORBIT_UNLISTED_DEVICE_TTL_MS', 3600000, 1, INT_MAX),
    limits: {
      signupPerHour: intVar(env, 'ORBIT_LIMIT_SIGNUP_PER_HOUR', 5, 1, INT_MAX),
      failuresPerUsernamePerHour: intVar(env, 'ORBIT_LIMIT_FAILURES_PER_USERNAME_PER_HOUR', 10, 1, INT_MAX),
      failuresPerIpPerHour: intVar(env, 'ORBIT_LIMIT_FAILURES_PER_IP_PER_HOUR', 30, 1, INT_MAX),
      saltPerIpPerMinute: intVar(env, 'ORBIT_LIMIT_SALT_PER_IP_PER_MINUTE', 60, 1, INT_MAX),
      bundlesPerAccountPerHour: intVar(env, 'ORBIT_LIMIT_BUNDLES_PER_ACCOUNT_PER_HOUR', 60, 1, INT_MAX),
      bundleTargetsPerAccountPerHour: intVar(env, 'ORBIT_LIMIT_BUNDLE_TARGETS_PER_ACCOUNT_PER_HOUR', 30, 1, INT_MAX),
      bundlesPerIpPerHour: intVar(env, 'ORBIT_LIMIT_BUNDLES_PER_IP_PER_HOUR', 300, 1, INT_MAX),
      sendsPerAccountPerMinute: intVar(env, 'ORBIT_LIMIT_SENDS_PER_ACCOUNT_PER_MINUTE', 120, 1, INT_MAX),
      sendRecipientsPerAccountPerHour: intVar(
        env,
        'ORBIT_LIMIT_SEND_RECIPIENTS_PER_ACCOUNT_PER_HOUR',
        50,
        1,
        INT_MAX,
      ),
      sendTargetsPerAccountPerDay: intVar(env, 'ORBIT_LIMIT_SEND_TARGETS_PER_ACCOUNT_PER_DAY', 20, 1, INT_MAX),
      linkPerAccountPerHour: intVar(env, 'ORBIT_LIMIT_LINK_PER_ACCOUNT_PER_HOUR', 30, 1, INT_MAX),
      deliveryTokenPerAccountPerHour: intVar(env, 'ORBIT_LIMIT_DELIVERY_TOKEN_PER_ACCOUNT_PER_HOUR', 10, 1, INT_MAX),
      sealedSendsPerIpPerHour: intVar(env, 'ORBIT_LIMIT_SEALED_SENDS_PER_IP_PER_HOUR', 600, 1, INT_MAX),
      sealedBundlesPerIpPerHour: intVar(env, 'ORBIT_LIMIT_SEALED_BUNDLES_PER_IP_PER_HOUR', 120, 1, INT_MAX),
      sealedSendsPerRecipientPerHour: intVar(env, 'ORBIT_LIMIT_SEALED_SENDS_PER_RECIPIENT_PER_HOUR', 1000, 1, INT_MAX),
      blobUploadsPerAccountPerHour: intVar(env, 'ORBIT_LIMIT_BLOB_UPLOADS_PER_ACCOUNT_PER_HOUR', 60, 1, INT_MAX),
      blobBytesPerAccountPerDay: intVar(env, 'ORBIT_LIMIT_BLOB_BYTES_PER_ACCOUNT_PER_DAY', 524_288_000, 1, INT_MAX),
      blobDownloadsPerIpPerHour: intVar(env, 'ORBIT_LIMIT_BLOB_DOWNLOADS_PER_IP_PER_HOUR', 2000, 1, INT_MAX),
    },
    blobs: parseBlobs(env),
    queueMaxPerDevice: intVar(env, 'ORBIT_QUEUE_MAX_PER_DEVICE', 5000, 1, INT_MAX),
    ws: {
      ackWindow: intVar(env, 'ORBIT_WS_ACK_WINDOW', 100, 1, 1000),
      authTimeoutMs: intVar(env, 'ORBIT_WS_AUTH_TIMEOUT_MS', 5000, 1, INT_MAX),
      pingIntervalMs: intVar(env, 'ORBIT_WS_PING_INTERVAL_MS', 30000, 1, INT_MAX),
    },
    hash: {
      opsLimit: intVar(env, 'ORBIT_HASH_OPS', 2, 1, 1000),
      memLimitBytes: intVar(env, 'ORBIT_HASH_MEM_BYTES', 19922944, 8192, INT_MAX),
      workers: intVar(env, 'ORBIT_HASH_WORKERS', defaultHashWorkers(availableParallelism()), 1, 256),
      queueMax: intVar(env, 'ORBIT_HASH_QUEUE_MAX', 64, 1, INT_MAX),
    },
  };
}
