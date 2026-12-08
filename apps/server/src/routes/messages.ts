import type { FastifyInstance } from 'fastify';
import { LIMITS, normalizeUsername, schemas, type SendMessagesRequest } from '@orbit/protocol';
import { requireDevice } from '../app';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { insertEnvelope, queueDepth } from '../queue';
import { admitDistinct, pairKey } from '../ratelimit';
import { b64in } from '../wire';
import { nameKey } from './auth';
import { BACKUP_BODY_LIMIT } from './backup';

/** SQLSTATE of a foreign-key violation. */
const FOREIGN_KEY_VIOLATION = '23503';

interface Target {
  deviceId: number;
  body: Uint8Array;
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
      const admit = (): void => {
        const wait = admitDistinct(ctx.sendPairs, ctx.sendRecipients, caller.accountId, pairKey(caller.accountId, nameKey(raw)));
        if (wait > 0) throw new ApiError('rate_limited', wait);
      };

      // An invalid name is never sent to the database; it gets the same 404 as one nobody holds.
      const username = normalizeUsername(raw);
      if (username === null) {
        admit();
        throw new ApiError('not_found');
      }

      // Shape checks that need decoding, before anything is locked or stored.
      const targets: Target[] = [];
      const seen = new Set<number>();
      for (const m of req.body.messages) {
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
          // A share lock on the account row: a device-list update (which locks it exclusively
          // first, as every account writer does) either committed before this read, so the version
          // check below sees it, or waits until this send has committed. Lock order is account,
          // then devices, as everywhere else.
          const acct = await tx.query(
            `SELECT id, device_list_version, device_list_ids
               FROM accounts WHERE username = $1 AND state = 'active' FOR SHARE`,
            [username],
          );
          const account = acct.rows[0];
          if (account === undefined) {
            admit();
            throw new ApiError('not_found');
          }
          if (account.device_list_version !== req.body.deviceListVersion) {
            admit();
            throw new ApiError('stale_device_list');
          }

          // The deliverable set: listed devices that still exist and have a signed prekey, minus the
          // caller's own device when sending to oneself. FOR UPDATE, in id order, in the same
          // statement: a removal or a signed-prekey change either committed before this read or
          // waits for this send, and concurrent sends to one device take turns, so the queue
          // bound below is checked and filled exactly. The fixed order cannot deadlock.
          const own = account.id === caller.accountId ? caller.deviceId : null;
          const devices = await tx.query(
            `SELECT id FROM devices
              WHERE account_id = $1 AND id = ANY($2::int[]) AND signed_prekey IS NOT NULL
                AND id IS DISTINCT FROM $3::int
              ORDER BY id
                FOR UPDATE`,
            [account.id, account.device_list_ids, own],
          );
          const wanted: number[] = devices.rows.map((d) => d.id as number).sort((x, y) => x - y);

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

          const expiresAt = ctx.now() + LIMITS.envelopeTtlMs;
          for (const t of targets) await insertEnvelope(tx, account.id, t.deviceId, t.body, expiresAt);
          return { accountId: account.id as string, deviceIds: wanted };
        });
      } catch (err) {
        // Defence in depth: the row locks above make a vanished device impossible between the
        // check and the insert, but if it ever happened it is the same answer as any other
        // stale device set, never a 500.
        if ((err as { code?: unknown } | null)?.code === FOREIGN_KEY_VIOLATION) throw new ApiError('stale_device_list');
        throw err;
      }

      for (const deviceId of delivered.deviceIds) ctx.notifier.notify(delivered.accountId, deviceId);
      return reply.code(204).send();
    },
  );
}
