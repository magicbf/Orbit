import { concat, utf8, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { aeadDecrypt, aeadEncrypt, argon2id, hkdf, randomBytes } from './primitives';

export const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RECOVERY_LENGTH = 24;
const VERSION = 0x01;
const EMPTY: Bytes = new Uint8Array(0);

export const PASSWORD_KDF = { opsLimit: 3, memLimitBytes: 64 * 1024 * 1024, saltBytes: 16 } as const;

const BACKUP_AD = utf8('Orbit_Backup_v1');
const PROFILE_AD = utf8('Orbit_Profile_v1');

function requireKey32(key: Bytes, what: string): void {
  if (key.length !== 32) throw new CryptoError('bad_length', `${what} must be 32 bytes`);
}

/** 24 Crockford base32 characters (120 bits), formatted as six dash-separated groups of four. */
export function generateRecoveryCode(): string {
  // 256 is a multiple of 32, so `byte & 31` is unbiased.
  const rnd = randomBytes(RECOVERY_LENGTH);
  let out = '';
  for (let i = 0; i < RECOVERY_LENGTH; i++) {
    if (i > 0 && i % 4 === 0) out += '-';
    out += RECOVERY_ALPHABET[rnd[i]! & 31]!;
  }
  return out;
}

/** Shared by recovery and link codes: uppercase, drop whitespace and `-`, O→0, I→1, L→1; exact length and alphabet. */
export function normalizeCode(input: string, length: number, errorCode: 'invalid_recovery_code' | 'invalid_link_code'): string {
  const n = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replaceAll('O', '0')
    .replaceAll('I', '1')
    .replaceAll('L', '1');
  if (n.length !== length) throw new CryptoError(errorCode);
  for (const ch of n) {
    if (!RECOVERY_ALPHABET.includes(ch)) throw new CryptoError(errorCode);
  }
  return n;
}

export function normalizeRecoveryCode(input: string): string {
  return normalizeCode(input, RECOVERY_LENGTH, 'invalid_recovery_code');
}

export function deriveRecoveryKeys(code: string): { recoveryAuthKey: Bytes; backupKey: Bytes } {
  const ikm = utf8(normalizeRecoveryCode(code));
  return {
    recoveryAuthKey: hkdf(ikm, EMPTY, 'Orbit_RecoveryAuth_v1', 32),
    backupKey: hkdf(ikm, EMPTY, 'Orbit_BackupKey_v1', 32),
  };
}

export function derivePasswordAuthKey(password: string, salt: Bytes): Bytes {
  if (salt.length !== PASSWORD_KDF.saltBytes) throw new CryptoError('bad_length', 'salt must be 16 bytes');
  const normalized = password.normalize('NFKC');
  const encoded = utf8(normalized);
  // Reject lone surrogates: they would silently encode as U+FFFD.
  let wellFormed: string;
  try {
    wellFormed = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(encoded);
  } catch {
    throw new CryptoError('bad_length', 'password is not well-formed text');
  }
  if (wellFormed !== normalized) throw new CryptoError('bad_length', 'password is not well-formed text');
  return argon2id(encoded, salt, PASSWORD_KDF.opsLimit, PASSWORD_KDF.memLimitBytes, 32);
}

function seal(key: Bytes, plaintext: Bytes, ad: Bytes, what: string): Bytes {
  requireKey32(key, what);
  return concat(Uint8Array.of(VERSION), aeadEncrypt(key, plaintext, ad));
}

function open(key: Bytes, box: Bytes, ad: Bytes, what: string): Bytes {
  requireKey32(key, what);
  if (box.length === 0) throw new CryptoError('decrypt_failed');
  if (box[0] !== VERSION) throw new CryptoError('bad_version');
  return aeadDecrypt(key, box.subarray(1), ad);
}

export function encryptBackup(backupKey: Bytes, plaintext: Bytes): Bytes {
  return seal(backupKey, plaintext, BACKUP_AD, 'backupKey');
}

export function decryptBackup(backupKey: Bytes, box: Bytes): Bytes {
  return open(backupKey, box, BACKUP_AD, 'backupKey');
}

export function generateProfileKey(): Bytes {
  return randomBytes(32);
}

export function deriveDeliveryToken(profileKey: Bytes): Bytes {
  requireKey32(profileKey, 'profileKey');
  return hkdf(profileKey, EMPTY, 'Orbit_DeliveryToken_v1', 16);
}

export function encryptProfile(profileKey: Bytes, plaintext: Bytes): Bytes {
  return seal(profileKey, plaintext, PROFILE_AD, 'profileKey');
}

export function decryptProfile(profileKey: Bytes, box: Bytes): Bytes {
  return open(profileKey, box, PROFILE_AD, 'profileKey');
}
