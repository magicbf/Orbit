/**
 * Why the stored data cannot be read:
 * - `missing_key`: the database holds data but its encryption key is gone (the profile was partly cleared);
 * - `decrypt_failed`: a stored value does not decrypt under the key and its key name (tampered, moved or corrupt);
 * - `unavailable`: IndexedDB is missing, refused (private mode, policy) or blocked.
 *
 * The session layer shows this as "storage unreadable" and offers only to erase this browser: it never starts a fresh
 * account over unreadable data. The message names the reason only, never a key name or a value.
 */
export type StorageUnreadableReason = 'missing_key' | 'decrypt_failed' | 'unavailable';

export class StorageUnreadableError extends Error {
  readonly reason: StorageUnreadableReason;

  constructor(reason: StorageUnreadableReason, options?: { cause?: unknown }) {
    super(`storage unreadable: ${reason}`, options);
    this.name = 'StorageUnreadableError';
    this.reason = reason;
  }
}
