import type { FastifyInstance, FastifyRequest } from 'fastify';
import { LIMITS, normalizeUsername, schemas, type SendMessagesRequest } from '@orbit/protocol';
import { requireDevice, safeCode } from '../app';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { insertEnvelope, queueDepth } from '../queue';
import { admitDistinct, pairKey } from '../ratelimit';
import type { AppContext } from '../context';
import { b64in } from '../wire';
import { nameKey } from './auth';
import { BACKUP_BODY_LIMIT } from './backup';

/** SQLSTATE of a deadlock the database resolved by aborting this transaction. */
const DEADLOCK_DETECTED = '40P01';
/** SQLSTATE of a foreign-key violation. */
const FOREIGN_KEY_VIOLATION = '23503';

interface Target {
  deviceId: number;
  body: Uint8Array;
}

/** The sending device of an authenticated send; `null` for a sealed send, which has no sender. */
export interface SendCaller {
  accountId: string;
  deviceId: number;
}

/**
 * The body both send routes share: checks the envelopes, locks the recipient's devices, checks the
 * device list, stores one envelope per device and notifies. `admit` runs wherever the outcome
 * counts as a new distinct target (a no-op for a sealed send). Throws `ApiError`.
 */
export async function sendToUsername(
  ctx: AppContext,
  req: FastifyRequest,
  caller: SendCaller | null,
  raw: string,
  request: SendMessagesRequest,
  admit: () => void,
): Promise<void> {
  // An invalid name is never sent to the database; it gets the same 404 as one nobody holds.
  const username = normalizeUsername(raw);
  if (username === null) {
    admit();
    throw new ApiError('not_found');
  }

  // Shape checks that need decoding, before anything is locked or stored.
  const targets: Target[] = [];
  const seen = new Set<number>();
  for (const m of request.messages) {
    const body = b64in(m.envelope);
    if (body.length < LIMITS.minEnvelopeBytes || body.length > LIMITS.maxEnvelopeBytes) throw new ApiError('invalid_request');
    if (seen.has(m.deviceId)) throw new ApiError('invalid_request');
    seen.add(m.deviceId);
    targets.push({ deviceId: m.deviceId, body });
  }
  targets.sort((x, y) => x.deviceId - y.deviceId);

  let delivered: { accountId: string; deviceIds: number[] };
  try {
    delivered = await withTx(ctx.pool, async (tx) => {
      // No lock on the account row: sends to one recipient must not hold it, or a steady stream
      // of them would keep the recipient's own account writers (device removal, device-list
      // update, login, backup, recovery) waiting for ever. Correctness comes from locking the
      // device rows and then re-reading the version (below). A device-list update that
      // committed before our device lock is seen by that re-read; one still in flight holds
      // FOR SHARE on every device it lists, so our FOR UPDATE waits for it and the re-read then
      // sees its version; one that starts later serialises after this send. A device removal or
      // recovery reset deletes device rows, which the same locking statement sees or waits for.
      const acct = await tx.query(
        `SELECT id, device_list_version, device_list_ids
           FROM accounts WHERE username = $1 AND state = 'active'`,
        [username],
      );
      const account = acct.rows[0];
      if (account === undefined) {
        admit();
        throw new ApiError('not_found');
      }
      if (account.device_list_version !== request.deviceListVersion) {
        admit();
        throw new ApiError('stale_device_list');
      }

      // The deliverable set: listed devices that still exist and have a signed prekey, minus the
      // caller's own device when sending to oneself. FOR UPDATE, in id order, in the same
      // statement that selects the set, so it reflects the locked rows: a removal or a
      // signed-prekey change either committed before this read or waits for this send, and
      // concurrent sends to one device take turns, so the queue bound below is checked and
      // filled exactly. Id order cannot deadlock against another locker of several device rows
      // as long as every such locker also takes them in id order (the device-list update, the
      // recovery reset and the account deletion do); a 40P01 is mapped to 409 below regardless.
      const own = caller !== null && account.id === caller.accountId ? caller.deviceId : null;
      const devices = await tx.query(
        `SELECT id FROM devices
          WHERE account_id = $1 AND id = ANY($2::int[]) AND signed_prekey IS NOT NULL
            AND id IS DISTINCT FROM $3::int
          ORDER BY id
            FOR UPDATE`,
        [account.id, account.device_list_ids, own],
      );
      const wanted: number[] = devices.rows.map((d) => d.id as number);

      // Re-read in a fresh statement (so after any wait for the device locks): the list the
      // set was computed from must still be the current one, and the account still active.
      const again = await tx.query(
        `SELECT device_list_version FROM accounts WHERE id = $1 AND state = 'active'`,
        [account.id],
      );
      if (again.rows[0] === undefined) {
        admit();
        throw new ApiError('not_found');
      }
      if (again.rows[0].device_list_version !== account.device_list_version) {
        admit();
        throw new ApiError('stale_device_list');
      }

      // Nothing to deliver to and nothing sent: a no-op.
      if (wanted.length === 0 && targets.length === 0) return { accountId: account.id as string, deviceIds: [] };

      admit();
      // Exactly one envelope per deliverable device: no more, no fewer.
      if (wanted.length !== targets.length || wanted.some((id, i) => id !== (targets[i] as Target).deviceId)) {
        throw new ApiError('stale_device_list');
      }

      for (const t of targets) {
        if ((await queueDepth(tx, account.id, t.deviceId)) >= ctx.config.queueMaxPerDevice) {
          throw new ApiError('queue_full');
        }
      }

      const ephemeral = request.ephemeral === true;
      const expiresAt = ctx.now() + (ephemeral ? LIMITS.ephemeralTtlMs : LIMITS.envelopeTtlMs);
      for (const t of targets) await insertEnvelope(tx, account.id, t.deviceId, t.body, expiresAt, ephemeral);
      return { accountId: account.id as string, deviceIds: wanted };
    });
  } catch (err) {
    // Defence in depth: the row locks above make a vanished device impossible between the
    // check and the insert, but if it ever happened it is the same answer as any other
    // stale device set, never a 500.
    if ((err as { code?: unknown } | null)?.code === FOREIGN_KEY_VIOLATION) throw new ApiError('stale_device_list');
    // Defence in depth: a deadlock with some other writer of device rows rolled this send back
    // and stored nothing. To the client it is the same as any lost race: fetch the list again
    // and retry, never a 500.
    if ((err as { code?: unknown } | null)?.code === DEADLOCK_DETECTED) throw new ApiError('stale_device_list');
    throw err;
  }

  // The send is stored; a failing notifier (the interface is pluggable) must not undo that.
  for (const deviceId of delivered.deviceIds) {
    try {
      ctx.notifier.notify(delivered.accountId, deviceId);
    } catch (err) {
      req.log.error({ code: safeCode(err) }, 'delivery notification failed');
    }
  }
}

export async function registerMessageRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.post<{ Params: { username: string }; Body: SendMessagesRequest }>(
    '/v1/messages/:username',
    // A send carries up to 64 envelopes of up to 64 KiB each; the backup upload's limit covers it.
    { schema: { body: schemas.sendMessages }, bodyLimit: BACKUP_BODY_LIMIT, onRequest: requireDevice },
    async (req, reply) => {
      const caller = req.device;
      const raw = req.params.username;

      // Every request that gets this far costs the caller one send, whatever its recipient.
      if (ctx.sendAccountLimiter.isLimited(caller.accountId)) {
        throw new ApiError('rate_limited', ctx.sendAccountLimiter.retryAfterSeconds(caller.accountId));
      }
      ctx.sendAccountLimiter.add(caller.accountId);

      // A recipient counts as a new distinct target on every outcome except an empty no-op send
      // (nothing to deliver, so nothing learnt), which is why this runs lazily, at each point
      // where the outcome is known not to be one. A refused or already seen target records
      // nothing more (`admitDistinct`), so calling it again is harmless. The key is fixed-size.
      // The daily limit (first contacts) is checked first so that a refusal by it records nothing
      // in the hourly one.
      const admit = (): void => {
        const key = pairKey(caller.accountId, nameKey(raw));
        const day = admitDistinct(ctx.sendTargetPairs, ctx.sendTargets, caller.accountId, key);
        if (day > 0) throw new ApiError('rate_limited', day);
        const wait = admitDistinct(ctx.sendPairs, ctx.sendRecipients, caller.accountId, key);
        if (wait > 0) throw new ApiError('rate_limited', wait);
      };
      await sendToUsername(ctx, req, caller, raw, req.body, admit);
      return reply.code(204).send();
    },
  );
}
