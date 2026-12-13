import { fromBase64Url, paddedSize, toBase64Url } from '@orbit/crypto';
import { LIMITS } from '@orbit/protocol';
import { OrbitError } from './errors';
import { keys } from './state';
import type { Store } from './types';

/** Re-upload when the upload is older than this (29 days); the server keeps a blob for 30. */
export const REUPLOAD_AFTER_MS = 2_505_600_000;

/** Longest side the protocol allows. */
const MAX_SIDE = 2048;

/** version byte + XChaCha20-Poly1305 nonce (24) + tag (16), around the padded plaintext (see `encryptAttachment`). */
const CIPHERTEXT_OVERHEAD = 1 + 24 + 16;

/** The size of the encrypted photo, from the JPEG length alone (the plaintext is padded with its 4-byte length). */
export function encryptedSize(plainLength: number): number {
  return CIPHERTEXT_OVERHEAD + paddedSize(plainLength + 4);
}

function dimension(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_SIDE;
}

/** Throws `invalid_request` unless the photo can be sent; needs neither the store nor the network. */
export function validatePhoto(photo: unknown): { bytes: Uint8Array; width: number; height: number } {
  const p = photo as { bytes?: unknown; width?: unknown; height?: unknown } | null;
  if (typeof p !== 'object' || p === null || !(p.bytes instanceof Uint8Array) || p.bytes.length < 1) throw new OrbitError('invalid_request');
  if (!dimension(p.width) || !dimension(p.height)) throw new OrbitError('invalid_request');
  if (encryptedSize(p.bytes.length) > LIMITS.maxBlobBytes) throw new OrbitError('invalid_request');
  return { bytes: p.bytes, width: p.width, height: p.height };
}

export const photoValue = (bytes: Uint8Array): string => toBase64Url(bytes);

/** The plain JPEG kept for a photo message, or null. */
export async function readPhoto(store: Store, id: unknown): Promise<Uint8Array | null> {
  if (typeof id !== 'string') throw new OrbitError('invalid_request');
  const v = await store.get(keys.photo(id));
  return v === undefined ? null : fromBase64Url(v);
}
