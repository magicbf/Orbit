import type { ErrorCode } from '@orbit/protocol';

export type OrbitErrorCode =
  | ErrorCode
  | 'network'
  | 'identity_changed'
  | 'unknown_recipient'
  | 'identity_required'
  | 'not_signed_in'
  | 'cancelled'
  | 'invalid_state'
  | 'bad_response'
  | 'link_not_found'
  | 'invalid_recovery_code';

export class OrbitError extends Error {
  readonly code: OrbitErrorCode;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: OrbitErrorCode, retryAfterSeconds?: number) {
    super(code);
    this.name = 'OrbitError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
