import type { ErrorCode } from '@orbit/protocol';

/** An error with a wire code; the app's error handler turns it into `{ error: code }`. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(code: ErrorCode, retryAfterSeconds?: number) {
    super(code);
    this.name = 'ApiError';
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}
