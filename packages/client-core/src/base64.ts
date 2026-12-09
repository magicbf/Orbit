import { fromBase64Url, toBase64Url, type Bytes } from '@orbit/crypto';

/** Non-empty, canonical unpadded base64url (decodes and re-encodes to the same text); otherwise undefined. */
export function decodeB64(v: unknown): Bytes | undefined {
  if (typeof v !== 'string' || v.length === 0 || !/^[A-Za-z0-9_-]+$/.test(v)) return undefined;
  try {
    const bytes = fromBase64Url(v);
    return toBase64Url(bytes) === v ? bytes : undefined;
  } catch {
    return undefined;
  }
}
