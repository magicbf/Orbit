import {
  aeadDecrypt,
  aeadEncrypt,
  concat,
  hkdf,
  hmacSha256,
  sha256,
  utf8,
  type Bytes,
} from '@orbit/crypto';

export interface ServerKeys {
  fakeSalt: Bytes;
  pow: Bytes;
  retiredName: Bytes;
  totp: Bytes;
}

const EMPTY: Bytes = new Uint8Array(0);

function subkey(master: Bytes, label: string): Bytes {
  return hkdf(master, EMPTY, label, 32);
}

export function deriveServerKeys(master: Bytes): ServerKeys {
  return {
    fakeSalt: subkey(master, 'Orbit_Server_FakeSalt_v1'),
    pow: subkey(master, 'Orbit_Server_PowChallenge_v1'),
    retiredName: subkey(master, 'Orbit_Server_RetiredName_v1'),
    totp: subkey(master, 'Orbit_Server_TotpKey_v1'),
  };
}

/** Deterministic 16-byte salt returned for unknown usernames so they look like real accounts. */
export function fakeSalt(keys: ServerKeys, username: string): Bytes {
  return hmacSha256(keys.fakeSalt, utf8(username)).slice(0, 16);
}

/** Keyed hash under which a deleted username is retired without storing the name itself. */
export function retiredNameHmac(keys: ServerKeys, username: string): Bytes {
  return hmacSha256(keys.retiredName, utf8(username));
}

function totpAd(accountId: string): Bytes {
  return concat(utf8('Orbit_Server_Totp_v1'), utf8(accountId));
}

export function encryptTotpSecret(keys: ServerKeys, accountId: string, secret: Bytes): Bytes {
  return aeadEncrypt(keys.totp, secret, totpAd(accountId));
}

/** Throws `CryptoError('decrypt_failed')` for a wrong account id or a tampered box. */
export function decryptTotpSecret(keys: ServerKeys, accountId: string, box: Bytes): Bytes {
  return aeadDecrypt(keys.totp, box, totpAd(accountId));
}

export function recoveryVerifier(recoveryAuthKey: Bytes): Bytes {
  return sha256(concat(utf8('Orbit_Server_RecoveryVerifier_v1'), recoveryAuthKey));
}
