import { randomBytes, sha256, toBase64Url, type Bytes } from '@orbit/crypto';
import type { OneTimePreKeyWire, SignedPreKeyWire } from '@orbit/protocol';
import type { AppContext } from './context';
import type { Pool, Queryable } from './db';
import { ApiError } from './errors';
import { retiredNameHmac, type ServerKeys } from './secrets';
import { matchTotp } from './totp';
import { b64in } from './wire';

/** `devices.signed_prekey_id` is a 32-bit signed column. */
const SIGNED_PREKEY_ID_COLUMN_MAX = 2_147_483_647;

/** Deletes pending accounts whose `pending_expires_at` has been reached; returns how many. */
export async function sweepExpiredPending(pool: Pool, nowMs: number): Promise<number> {
  const res = await pool.query(
    `DELETE FROM accounts WHERE state = 'pending' AND pending_expires_at <= $1`,
    [nowMs],
  );
  return res.rowCount ?? 0;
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
 * stored). The id comes from an atomic increment of `next_device_id`, so concurrent callers
 * never share one. Run it inside the caller's transaction.
 */
export async function createDevice(
  q: Queryable,
  ctx: AppContext,
  accountId: string,
  keys: { signedPreKey?: SignedPreKeyWire; oneTimePreKeys?: OneTimePreKeyWire[] } = {},
): Promise<{ deviceId: number; token: string }> {
  const { signedPreKey, oneTimePreKeys = [] } = keys;
  if (signedPreKey !== undefined && signedPreKey.id > SIGNED_PREKEY_ID_COLUMN_MAX) {
    throw new ApiError('invalid_request');
  }
  const spkPublic = signedPreKey && b64in(signedPreKey.publicKey, 32);
  const spkSignature = signedPreKey && b64in(signedPreKey.signature, 64);
  const otkIds = oneTimePreKeys.map((k) => k.id);
  const otkKeys = oneTimePreKeys.map((k) => Buffer.from(b64in(k.publicKey, 32)));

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
      spkPublic ? Buffer.from(spkPublic) : null,
      spkSignature ? Buffer.from(spkSignature) : null,
      ctx.now(),
    ],
  );
  if (oneTimePreKeys.length > 0) {
    await q.query(
      `INSERT INTO one_time_prekeys (account_id, device_id, id, public_key)
       SELECT $1, $2, k.id, k.public_key FROM unnest($3::bigint[], $4::bytea[]) AS k(id, public_key)`,
      [accountId, deviceId, otkIds, otkKeys],
    );
  }
  return { deviceId, token: toBase64Url(token) };
}
