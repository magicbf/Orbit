import _sodium from 'libsodium-wrappers-sumo';
import { CryptoError } from './errors';

type Sodium = typeof _sodium;

let ready = false;

/** Initialise libsodium. Idempotent. */
export async function initCrypto(): Promise<void> {
  if (ready) return;
  await _sodium.ready;
  ready = true;
}

/** The ready libsodium instance; throws `not_initialized` before initCrypto(). */
export function sodium(): Sodium {
  if (!ready) throw new CryptoError('not_initialized');
  return _sodium;
}
