import { concat, utf8, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { sha512 } from './primitives';
import { sodium } from './sodium';

const KEY_LEN = 32;
const FP_LEN = 32;
const ITERATIONS = 5200;
const QR_VERSION = 1;
const QR_LEN = 1 + 2 * FP_LEN;
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function encodeUsername(username: string): Bytes {
  const bytes = utf8(username);
  if (bytes.length < 1 || bytes.length > 255) throw new CryptoError('bad_length', 'username length');
  let decoded: string;
  try {
    decoded = strictUtf8.decode(bytes);
  } catch {
    throw new CryptoError('bad_length', 'username not well-formed');
  }
  if (decoded !== username) throw new CryptoError('bad_length', 'username not well-formed');
  return bytes;
}

function fingerprint(username: string, key: Bytes): Bytes {
  if (key.length !== KEY_LEN) throw new CryptoError('bad_length', 'identity key length');
  let h = sha512(concat(Uint8Array.of(0, 0), key, encodeUsername(username)));
  for (let i = 1; i < ITERATIONS; i++) h = sha512(concat(h, key));
  return h.slice(0, FP_LEN);
}

function fingerprintDigits(fp: Bytes): string {
  let out = '';
  for (let c = 0; c < 6; c++) {
    let v = 0;
    for (let i = 0; i < 5; i++) v = (v * 256 + fp[c * 5 + i]!) % 100000;
    out += v.toString().padStart(5, '0');
  }
  return out;
}

/** 60-digit safety number; identical on both sides. */
export function safetyNumber(
  localUsername: string,
  localIdentityKey: Bytes,
  remoteUsername: string,
  remoteIdentityKey: Bytes,
): string {
  const a = fingerprintDigits(fingerprint(localUsername, localIdentityKey));
  const b = fingerprintDigits(fingerprint(remoteUsername, remoteIdentityKey));
  return a <= b ? a + b : b + a;
}

/** 12 groups of 5 digits separated by spaces. */
export function formatSafetyNumber(n: string): string {
  if (!/^\d{60}$/.test(n)) throw new CryptoError('bad_length', 'safety number must be 60 digits');
  return n.match(/\d{5}/g)!.join(' ');
}

/** `0x01 || fp(local) || fp(remote)` from the generating side's perspective. */
export function safetyQrPayload(
  localUsername: string,
  localIdentityKey: Bytes,
  remoteUsername: string,
  remoteIdentityKey: Bytes,
): Bytes {
  return concat(
    Uint8Array.of(QR_VERSION),
    fingerprint(localUsername, localIdentityKey),
    fingerprint(remoteUsername, remoteIdentityKey),
  );
}

/** True only if `scanned` was produced by the remote side. Malformed scans yield false. */
export function verifySafetyQr(
  scanned: Bytes,
  localUsername: string,
  localIdentityKey: Bytes,
  remoteUsername: string,
  remoteIdentityKey: Bytes,
): boolean {
  const localFp = fingerprint(localUsername, localIdentityKey);
  const remoteFp = fingerprint(remoteUsername, remoteIdentityKey);
  if (scanned.length !== QR_LEN || scanned[0] !== QR_VERSION) return false;
  const s = sodium();
  const first = s.memcmp(scanned.subarray(1, 1 + FP_LEN), remoteFp);
  const second = s.memcmp(scanned.subarray(1 + FP_LEN), localFp);
  return first && second;
}
