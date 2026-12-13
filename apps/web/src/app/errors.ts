import type { OrbitErrorCode } from '@orbit/client-core';
import type { ErrorCode } from '@orbit/protocol';

/**
 * The user-facing text of every error code `client-core` can reject with: the server's codes (`ErrorCode`, protocol
 * §8.3) and the client's own (`OrbitErrorCode`). Short, calm, and saying what the user can do. The type makes the
 * table complete at compile time; `test/errors.test.ts` checks it against the runtime list of server codes.
 */
export const ERROR_TEXTS: Record<ErrorCode | OrbitErrorCode, string> = {
  invalid_request: 'That was not accepted. Check what you entered and try again.',
  invalid_credentials: 'The username, password or code did not match. Check them and try again.',
  invalid_pow: 'The sign-up check did not go through. Please try again.',
  username_unavailable: 'That username is taken. Try another one.',
  version_conflict: 'Something changed at the same time. Please try again.',
  stale_device_list: 'Your list of devices changed meanwhile. Please try again.',
  duplicate_prekey: 'This device’s keys were already uploaded. Please try again.',
  too_many_devices: 'This account has too many devices. Remove one in Devices, then try again.',
  unknown_device: 'That device is no longer part of this account. Refresh the list and try again.',
  bad_signature: 'A signature did not check out, so nothing was changed. Please try again.',
  too_large: 'That is too large to send. Try something shorter.',
  rate_limited: 'Too many attempts for now. Wait a moment, then try again.',
  not_found: 'That could not be found. Check the username and try again.',
  queue_full: 'Their inbox is full right now. Try again later.',
  busy: 'The server is busy. Try again in a moment.',
  forbidden: 'This device is not allowed to do that.',
  bad_delivery_token: 'That delivery check did not match. Try again later.',
  internal: 'The server ran into a problem. Try again in a moment.',
  network: 'You are offline or the server cannot be reached. Check your connection and try again.',
  identity_changed: 'This contact’s key changed. Review the new key before you continue.',
  unknown_recipient: 'There is no Orbit user with that username. Check the spelling.',
  identity_required: 'This browser holds another account. To use a different one, erase this browser first.',
  not_signed_in: 'You are signed out. Sign in again to continue.',
  cancelled: 'That was cancelled. Try again when you are ready.',
  invalid_state: 'That cannot be done right now. Refresh and try again.',
  bad_response: 'The server’s answer could not be verified. Try again later.',
  link_not_found: 'That device is not asking to be linked any more. Start again on the new device.',
  invalid_recovery_code: 'That recovery code did not match. Check it and try again.',
};

export const GENERIC_ERROR_TEXT = 'Something went wrong. Please try again.';

/** The browser refused a write because its storage for Orbit is full. */
export const STORAGE_FULL_TEXT = "Orbit's storage in this browser is full. Free up space and try again.";

/** A `QuotaExceededError` (a DOMException, or an Error of that name), itself or as the `cause` of what was thrown. */
function isStorageFull(e: unknown): boolean {
  for (let depth = 0, cur: unknown = e; depth < 4 && typeof cur === 'object' && cur !== null; depth += 1) {
    if ((cur as { name?: unknown }).name === 'QuotaExceededError') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** A code is shown only when it looks like one: never free text that could carry a secret. */
const CODE_SHAPE = /^[a-z][a-z_]{0,39}$/;

function isOrbitErrorLike(e: unknown): e is { code: unknown; retryAfterSeconds?: unknown } {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'OrbitError' && 'code' in e;
}

/** The code of an `OrbitError`, or null for anything else. */
export function errorCode(e: unknown): string | null {
  return isOrbitErrorLike(e) && typeof e.code === 'string' ? e.code : null;
}

function waitText(seconds: number): string {
  if (seconds < 90) {
    const s = Math.max(1, Math.ceil(seconds));
    return `${s} ${s === 1 ? 'second' : 'seconds'}`;
  }
  const m = Math.ceil(seconds / 60);
  return `${m} minutes`;
}

/**
 * The text to show for a rejected call. An `OrbitError` (its `message` is its code) maps through `ERROR_TEXTS`;
 * `rate_limited` with a known wait says how long. Anything else gives the generic text: the message, stack or fields
 * of an unknown value are never shown (they may hold a secret). An OrbitError with a code this table does not know
 * adds the code in brackets.
 */
export function describeError(e: unknown): string {
  if (isStorageFull(e)) return STORAGE_FULL_TEXT;
  if (!isOrbitErrorLike(e)) return GENERIC_ERROR_TEXT;
  const { code } = e;
  if (typeof code !== 'string') return GENERIC_ERROR_TEXT;
  if (Object.hasOwn(ERROR_TEXTS, code)) {
    const known = code as OrbitErrorCode;
    const wait = e.retryAfterSeconds;
    if (known === 'rate_limited' && typeof wait === 'number' && Number.isFinite(wait) && wait > 0) {
      return `Too many attempts for now. Wait ${waitText(wait)}, then try again.`;
    }
    return ERROR_TEXTS[known];
  }
  return CODE_SHAPE.test(code) ? `${GENERIC_ERROR_TEXT} (${code})` : GENERIC_ERROR_TEXT;
}
