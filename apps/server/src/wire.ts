import { fromBase64Url, toBase64Url, type Bytes } from '@orbit/crypto';
import { ApiError } from './errors';

const B64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Decodes unpadded base64url. Padding, non-url-safe characters, a non-canonical
 * spelling (trailing bits set) or a length other than `expectedLength` is
 * `ApiError('invalid_request')`.
 */
export function b64in(value: string, expectedLength?: number): Bytes {
  if (typeof value !== 'string' || !B64URL.test(value)) throw new ApiError('invalid_request');
  let out: Bytes;
  try {
    out = fromBase64Url(value);
  } catch {
    throw new ApiError('invalid_request');
  }
  if (toBase64Url(out) !== value) throw new ApiError('invalid_request');
  if (expectedLength !== undefined && out.length !== expectedLength) throw new ApiError('invalid_request');
  return out;
}

export const b64out = toBase64Url;
