import type { Pool, Queryable } from './db';
import { retiredNameHmac, type ServerKeys } from './secrets';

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
