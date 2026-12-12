export type CryptoErrorCode =
  | 'not_initialized'
  | 'decrypt_failed'
  | 'bad_signature'
  | 'bad_version'
  | 'bad_length'
  | 'too_many_skipped'
  | 'duplicate_message'
  | 'unknown_prekey'
  | 'wrong_sender_key'
  | 'invalid_recovery_code'
  | 'invalid_link_code'
  | 'digest_mismatch'
  | 'too_large'
  | 'stale_device_list'
  | 'weak_key';

/** All errors thrown by @orbit/crypto. Messages must never contain key material. */
export class CryptoError extends Error {
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'CryptoError';
    this.code = code;
  }
}
