import type { Queryable } from './db';

/** Number of envelopes stored for one device (expired but unswept rows included). */
export async function queueDepth(q: Queryable, accountId: string, deviceId: number): Promise<number> {
  const res = await q.query(
    'SELECT count(*)::bigint AS n FROM envelopes WHERE account_id = $1 AND device_id = $2',
    [accountId, deviceId],
  );
  return res.rows[0].n as number;
}

/**
 * Stores one envelope and returns its id. Callers must hold the device row FOR UPDATE: the
 * WebSocket pump's `id > lastSentId` cursor relies on one device's ids committing in id order.
 * A missing `(account, device)` rejects with
 * SQLSTATE 23503; the caller decides what that means.
 */
export async function insertEnvelope(
  q: Queryable,
  accountId: string,
  deviceId: number,
  body: Uint8Array,
  expiresAt: number,
  ephemeral = false,
): Promise<number> {
  const res = await q.query(
    'INSERT INTO envelopes (account_id, device_id, body, expires_at, ephemeral) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [accountId, deviceId, Buffer.from(body), expiresAt, ephemeral],
  );
  return res.rows[0].id as number;
}

/** Live envelopes of one device with `id > afterId`, ascending by id, at most `limit`. */
export async function fetchEnvelopes(
  q: Queryable,
  accountId: string,
  deviceId: number,
  afterId: number,
  limit: number,
  now: number,
): Promise<{ id: number; body: Uint8Array }[]> {
  const res = await q.query(
    `SELECT id, body FROM envelopes
      WHERE account_id = $1 AND device_id = $2 AND id > $3 AND expires_at > $4
      ORDER BY id
      LIMIT $5`,
    [accountId, deviceId, afterId, now, limit],
  );
  return res.rows.map((r) => ({ id: r.id as number, body: new Uint8Array(r.body as Buffer) }));
}

/** Deletes the named envelopes of this device only; returns how many rows went. */
export async function ackEnvelopes(
  q: Queryable,
  accountId: string,
  deviceId: number,
  ids: number[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const res = await q.query(
    'DELETE FROM envelopes WHERE account_id = $1 AND device_id = $2 AND id = ANY($3::bigint[])',
    [accountId, deviceId, ids],
  );
  return res.rowCount ?? 0;
}

/** Deletes every envelope whose lifetime has ended; returns how many. */
export async function sweepExpiredEnvelopes(q: Queryable, now: number): Promise<number> {
  const res = await q.query('DELETE FROM envelopes WHERE expires_at <= $1', [now]);
  return res.rowCount ?? 0;
}

/** Deletes the expired ephemeral (typing) envelopes only, through their partial index; returns how many. Runs every few seconds. */
export async function sweepExpiredEphemeralEnvelopes(q: Queryable, now: number): Promise<number> {
  const res = await q.query('DELETE FROM envelopes WHERE ephemeral AND expires_at <= $1', [now]);
  return res.rowCount ?? 0;
}
