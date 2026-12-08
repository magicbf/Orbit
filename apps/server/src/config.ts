import { cpus } from 'node:os';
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
  trustProxy: boolean;
  powDifficultyBits: number;
  powTtlMs: number;
  pendingTtlMs: number;
  limits: {
    signupPerHour: number;
    failuresPerUsernamePerHour: number;
    failuresPerIpPerHour: number;
    saltPerIpPerMinute: number;
  };
  hash: { opsLimit: number; memLimitBytes: number; workers: number; queueMax: number };
}

type Env = Record<string, string | undefined>;

/** Parses an optional non-negative integer variable; unset or empty yields the default. */
function intVar(env: Env, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be an integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}`);
  }
  return n;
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
  const trust = env['ORBIT_TRUST_PROXY'];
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
    trustProxy: trust === '1' || trust === 'true',
    powDifficultyBits: intVar(env, 'ORBIT_POW_DIFFICULTY_BITS', 20, 0, 256),
    powTtlMs: intVar(env, 'ORBIT_POW_TTL_MS', 300000, 1, INT_MAX),
    pendingTtlMs: intVar(env, 'ORBIT_PENDING_TTL_MS', 3600000, 1, INT_MAX),
    limits: {
      signupPerHour: intVar(env, 'ORBIT_LIMIT_SIGNUP_PER_HOUR', 5, 1, INT_MAX),
      failuresPerUsernamePerHour: intVar(env, 'ORBIT_LIMIT_FAILURES_PER_USERNAME_PER_HOUR', 10, 1, INT_MAX),
      failuresPerIpPerHour: intVar(env, 'ORBIT_LIMIT_FAILURES_PER_IP_PER_HOUR', 30, 1, INT_MAX),
      saltPerIpPerMinute: intVar(env, 'ORBIT_LIMIT_SALT_PER_IP_PER_MINUTE', 60, 1, INT_MAX),
    },
    hash: {
      opsLimit: intVar(env, 'ORBIT_HASH_OPS', 2, 1, 1000),
      memLimitBytes: intVar(env, 'ORBIT_HASH_MEM_BYTES', 19922944, 8192, INT_MAX),
      workers: intVar(env, 'ORBIT_HASH_WORKERS', Math.min(4, cpus().length), 1, 256),
      queueMax: intVar(env, 'ORBIT_HASH_QUEUE_MAX', 64, 1, INT_MAX),
    },
  };
}
