import { timingSafeEqual } from 'node:crypto';
import { CryptoError, randomBytes, sha256, toBase64Url, type Bytes } from '@orbit/crypto';
import { LIMITS, type OneTimePreKeyWire, type SignedPreKeyWire } from '@orbit/protocol';
import type { AppContext } from './context';
import { withTx, type Pool, type Queryable } from './db';
import { ApiError } from './errors';
import { retiredNameHmac, type ServerKeys } from './secrets';
import { matchTotp } from './totp';
import { b64in } from './wire';

const U32_MAX = 4_294_967_295;

export interface DecodedSignedPreKey {
  id: number;
  publicKey: Bytes;
  signature: Bytes;
}

export interface DecodedOneTimePreKey {
  id: number;
  publicKey: Bytes;
}

declare const validatedBrand: unique symbol;

const BACKUP_VERSION_BYTE = 0x01;

/** The box starts `0x01` and is 41 bytes to 4 MiB long; anything else is `invalid_request`. */
export function decodeBackup(wire: string): Bytes {
  const box = b64in(wire);
  if (
    box[0] !== BACKUP_VERSION_BYTE ||
    box.length < LIMITS.minBackupBytes ||
    box.length > LIMITS.maxBackupBytes
  ) {
    throw new ApiError('invalid_request');
  }
  return box;
}

/** Prekeys that passed `validateDeviceKeys`; the only input `createDevice` accepts. */
export interface ValidatedDeviceKeys {
  readonly [validatedBrand]: true;
  signedPreKey?: DecodedSignedPreKey;
  oneTimePreKeys: DecodedOneTimePreKey[];
}

function isIntIn(n: unknown, min: number, max: number): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
}

/**
 * The one place a device's prekeys are checked, with no side effects. Throws
 * `ApiError('invalid_request')` for a key or signature that does not decode to exactly 32 or
 * 64 bytes, a signed prekey id outside 0..2^32-1, a one-time id outside 1..2^32-1, a repeated
 * one-time id, or more than 100 one-time prekeys. Run it before the transaction (and before
 * consuming a TOTP step); `createDevice` accepts only its result.
 */
export function validateDeviceKeys(
  keys: { signedPreKey?: SignedPreKeyWire; oneTimePreKeys?: OneTimePreKeyWire[] } = {},
): ValidatedDeviceKeys {
  const wireOneTime = keys.oneTimePreKeys ?? [];
  if (wireOneTime.length > LIMITS.maxOneTimePreKeysPerRequest) throw new ApiError('invalid_request');

  let signedPreKey: DecodedSignedPreKey | undefined;
  if (keys.signedPreKey !== undefined) {
    const spk = keys.signedPreKey;
    if (!isIntIn(spk.id, 0, U32_MAX)) throw new ApiError('invalid_request');
    signedPreKey = {
      id: spk.id,
      publicKey: b64in(spk.publicKey, LIMITS.keyBytes),
      signature: b64in(spk.signature, LIMITS.signatureBytes),
    };
  }

  const seen = new Set<number>();
  const oneTimePreKeys = wireOneTime.map((k): DecodedOneTimePreKey => {
    if (!isIntIn(k.id, 1, U32_MAX) || seen.has(k.id)) throw new ApiError('invalid_request');
    seen.add(k.id);
    return { id: k.id, publicKey: b64in(k.publicKey, LIMITS.keyBytes) };
  });

  const out = { oneTimePreKeys, ...(signedPreKey === undefined ? {} : { signedPreKey }) };
  return out as ValidatedDeviceKeys;
}

/** Runs a crypto check; a failed signature is `bad_signature`, any other crypto error a malformed request. */
export function checkSignature(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    if (err instanceof CryptoError) {
      throw new ApiError(err.code === 'bad_signature' ? 'bad_signature' : 'invalid_request');
    }
    throw err;
  }
}

/** The account's identity public key (the only key the server verifies signatures against). */
export async function loadIdentityKey(q: Queryable, accountId: string): Promise<Bytes> {
  const res = await q.query('SELECT identity_key FROM accounts WHERE id = $1', [accountId]);
  const key: Uint8Array | undefined = res.rows[0]?.identity_key;
  // requireDevice just proved the account exists; it can only vanish in a concurrent deletion.
  if (key === undefined) throw new ApiError('invalid_credentials');
  return new Uint8Array(key);
}

/**
 * Run first inside every token-authenticated write transaction. Locks the caller's account row
 * (it must still be active), then, in a separate statement, checks that the caller's device still
 * exists. A token is authenticated before the body is read, so by the time its write runs a
 * recovery reset, account deletion or device removal may have revoked it; such a request is a
 * plain `401 invalid_credentials` that changes nothing.
 *
 * Two statements on purpose: the second takes a fresh snapshot after any wait for the account
 * lock, so it sees a device deletion that committed meanwhile (a subquery in the locking
 * statement would not). Every device deletion holds the account lock too (recovery finish,
 * account deletion, `DELETE /v1/devices/:id`), so the device cannot vanish before commit. Lock
 * order is accounts, then devices, as everywhere else.
 */
export async function lockCaller(q: Queryable, caller: { accountId: string; deviceId: number }): Promise<void> {
  const account = await q.query(`SELECT 1 FROM accounts WHERE id = $1 AND state = 'active' FOR UPDATE`, [
    caller.accountId,
  ]);
  if (account.rows.length !== 1) throw new ApiError('invalid_credentials');
  const device = await q.query('SELECT 1 FROM devices WHERE account_id = $1 AND id = $2', [
    caller.accountId,
    caller.deviceId,
  ]);
  if (device.rows.length !== 1) throw new ApiError('invalid_credentials');
}

/** Deletes pending accounts whose `pending_expires_at` has been reached; returns how many. */
export async function sweepExpiredPending(pool: Pool, nowMs: number): Promise<number> {
  const res = await pool.query(
    `DELETE FROM accounts WHERE state = 'pending' AND pending_expires_at <= $1`,
    [nowMs],
  );
  return res.rowCount ?? 0;
}

/** Deletes link requests (and any bundle) whose lifetime has ended; returns how many. */
export async function sweepExpiredLinkRequests(pool: Pool, nowMs: number): Promise<number> {
  return withTx(pool, async (tx) => {
    // Take the rows in (account, device) order first, the order the cascade of the unlisted-device sweep deletes
    // them in, so two sweeps cannot each hold a row the other wants next.
    await tx.query(
      `SELECT 1 FROM link_requests WHERE expires_at <= $1 ORDER BY account_id, device_id FOR UPDATE`,
      [nowMs],
    );
    const res = await tx.query('DELETE FROM link_requests WHERE expires_at <= $1', [nowMs]);
    return res.rowCount ?? 0;
  });
}

/**
 * Deletes every device created at or before `nowMs - ttlMs` that its account's current signed
 * list does not name, and returns them. This is the same row delete as `DELETE /v1/devices/:id`
 * (prekeys, queued envelopes and the link request cascade). The caller closes their sockets.
 * Accounts are locked first, as every list writer does, so a list published at the same moment
 * that names a device either lands before this check (the device stays) or after it.
 */
export async function sweepUnlistedDevices(
  pool: Pool,
  nowMs: number,
  ttlMs: number,
): Promise<{ accountId: string; deviceId: number }[]> {
  const cutoff = nowMs - ttlMs;
  return withTx(pool, async (tx) => {
    const candidates = await tx.query(
      `SELECT DISTINCT a.id FROM accounts a JOIN devices d ON d.account_id = a.id
        WHERE d.created_at <= $1 AND NOT (d.id = ANY(a.device_list_ids)) ORDER BY a.id`,
      [cutoff],
    );
    if (candidates.rows.length === 0) return [];
    await tx.query('SELECT 1 FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [
      candidates.rows.map((r) => r.id),
    ]);
    // Pre-lock the doomed rows in (account, id) order, as sends and list writers do, so the
    // cascading delete below cannot deadlock with them. The predicate is re-evaluated here, after
    // the account locks, so a device a list has just named survives.
    await tx.query(
      `SELECT d.id FROM devices d JOIN accounts a ON a.id = d.account_id
        WHERE a.id = ANY($2::uuid[]) AND d.created_at <= $1 AND NOT (d.id = ANY(a.device_list_ids))
        ORDER BY d.account_id, d.id FOR UPDATE OF d`,
      [cutoff, candidates.rows.map((r) => r.id)],
    );
    const deleted = await tx.query(
      `DELETE FROM devices d USING accounts a
        WHERE a.id = d.account_id AND a.id = ANY($2::uuid[]) AND d.created_at <= $1
          AND NOT (d.id = ANY(a.device_list_ids))
        RETURNING d.account_id, d.id`,
      [cutoff, candidates.rows.map((r) => r.id)],
    );
    return deleted.rows.map((r) => ({ accountId: r.account_id as string, deviceId: r.id as number }));
  });
}

/** Whether a (lowercase) username was retired by an account deletion. */
export async function isUsernameRetired(q: Queryable, keys: ServerKeys, username: string): Promise<boolean> {
  const res = await q.query('SELECT 1 FROM retired_usernames WHERE name_hmac = $1', [
    Buffer.from(retiredNameHmac(keys, username)),
  ]);
  return res.rows.length > 0;
}

/**
 * Accepts `code` for the account if it matches a step in range that is newer than the last
 * one used, and records that step. The conditional UPDATE is the replay guard: of two
 * parallel calls with one code, only one sees `rowCount === 1`.
 */
export async function consumeTotp(
  q: Queryable,
  accountId: string,
  secret: Bytes,
  code: string,
  nowMs: number,
): Promise<boolean> {
  const step = matchTotp(secret, code, nowMs);
  if (step === null) return false;
  const res = await q.query('UPDATE accounts SET last_totp_step = $1 WHERE id = $2 AND last_totp_step < $1', [
    step,
    accountId,
  ]);
  return res.rowCount === 1;
}

/**
 * Creates the account's next device with an optional signed prekey and one-time prekeys,
 * and returns its id with a fresh session token (base64url, shown once; only its SHA-256 is
 * stored). `keys` must come from `validateDeviceKeys`, so nothing structural can fail inside
 * the caller's transaction. The id comes from an atomic increment of `next_device_id`, so
 * concurrent callers never share one. Run it inside the caller's transaction.
 */
export async function createDevice(
  q: Queryable,
  ctx: AppContext,
  accountId: string,
  keys: ValidatedDeviceKeys = validateDeviceKeys(),
): Promise<{ deviceId: number; token: string }> {
  const { signedPreKey, oneTimePreKeys } = keys;

  const alloc = await q.query(
    'UPDATE accounts SET next_device_id = next_device_id + 1 WHERE id = $1 RETURNING next_device_id - 1 AS device_id',
    [accountId],
  );
  const deviceId: number | undefined = alloc.rows[0]?.device_id;
  if (deviceId === undefined) throw new Error('account not found');

  const token = randomBytes(32);
  await q.query(
    `INSERT INTO devices (account_id, id, token_hash, signed_prekey_id, signed_prekey, signed_prekey_signature, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      accountId,
      deviceId,
      Buffer.from(sha256(token)),
      signedPreKey?.id ?? null,
      signedPreKey ? Buffer.from(signedPreKey.publicKey) : null,
      signedPreKey ? Buffer.from(signedPreKey.signature) : null,
      ctx.now(),
    ],
  );
  if (oneTimePreKeys.length > 0) {
    await q.query(
      `INSERT INTO one_time_prekeys (account_id, device_id, id, public_key)
       SELECT $1, $2, k.id, k.public_key FROM unnest($3::bigint[], $4::bytea[]) AS k(id, public_key)`,
      [
        accountId,
        deviceId,
        oneTimePreKeys.map((k) => k.id),
        oneTimePreKeys.map((k) => Buffer.from(k.publicKey)),
      ],
    );
  }
  return { deviceId, token: toBase64Url(token) };
}

/** Whether `token` hashes to the stored delivery-token hash; constant time, `false` when none is stored. */
export function deliveryTokenMatches(stored: Buffer | null, token: Bytes): boolean {
  const hash = Buffer.from(sha256(token));
  if (stored === null || stored.length !== hash.length) return false;
  return timingSafeEqual(stored, hash);
}
