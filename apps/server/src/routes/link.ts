import type { FastifyInstance } from 'fastify';
import {
  LIMITS,
  schemas,
  type LinkBundleResponse,
  type LinkRequestWire,
  type LinkRequestsResponse,
  type PutLinkBundleRequest,
} from '@orbit/protocol';
import { lockCaller } from '../accounts';
import { requireDevice } from '../app';
import { withTx, type Queryable } from '../db';
import { ApiError } from '../errors';
import { b64in, b64out } from '../wire';

/**
 * Exactly a maximal bundle in unpadded base64url inside `{"bundle":"…"}`; a bundle of even one
 * byte more is over the limit and answers 413 before the body is parsed.
 */
export const LINK_BUNDLE_BODY_LIMIT = Math.ceil((LIMITS.maxLinkBundleBytes * 4) / 3) + '{"bundle":""}'.length;

/** A canonical decimal 0 .. 2^32-1: no sign, space, leading zero or other garbage. */
const DEVICE_ID_PARAM = /^(?:0|[1-9][0-9]{0,9})$/;
const U32_MAX = 4_294_967_295;
/** Device ids are allocated from an `int` column, so no device row has a larger id. */
const INT32_MAX = 2_147_483_647;

/** Whether the device is named by the account's current signed device list. */
async function isListed(q: Queryable, accountId: string, deviceId: number): Promise<boolean> {
  const { rows } = await q.query('SELECT $2 = ANY(device_list_ids) AS listed FROM accounts WHERE id = $1', [
    accountId,
    deviceId,
  ]);
  return rows[0]?.listed === true;
}

export async function registerLinkRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.post<{ Body: LinkRequestWire }>(
    '/v1/link/requests',
    { schema: { body: schemas.postLinkRequest }, onRequest: requireDevice },
    async (req, reply) => {
      const { accountId, deviceId } = req.device;
      const publicKey = b64in(req.body.publicKey, LIMITS.keyBytes);
      const mac = b64in(req.body.mac, LIMITS.keyBytes);
      await withTx(ctx.pool, async (tx) => {
        await lockCaller(tx, req.device);
        if (await isListed(tx, accountId, deviceId)) throw new ApiError('forbidden');
        const now = ctx.now();
        if (ctx.linkAccountLimiter.isLimited(accountId)) {
          throw new ApiError('rate_limited', ctx.linkAccountLimiter.retryAfterSeconds(accountId));
        }
        // Open requests other than this device's own, which the new one replaces. A request of a device the
        // list names already is spent: it neither counts nor shows.
        const open = await tx.query(
          `SELECT expires_at FROM link_requests
            WHERE account_id = $1 AND device_id <> $2 AND expires_at > $3
              AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = $1 AND link_requests.device_id = ANY(a.device_list_ids))
            ORDER BY expires_at`,
          [accountId, deviceId, now],
        );
        if (open.rows.length >= LIMITS.maxOpenLinkRequests) {
          const wait = Math.ceil((open.rows[0].expires_at - now) / 1000);
          throw new ApiError('rate_limited', Math.max(1, wait));
        }
        await tx.query(
          `INSERT INTO link_requests (account_id, device_id, public_key, mac, bundle, created_at, expires_at)
           VALUES ($1, $2, $3, $4, NULL, $5, $6)
           ON CONFLICT (account_id, device_id) DO UPDATE
             SET public_key = EXCLUDED.public_key, mac = EXCLUDED.mac, bundle = NULL,
                 created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at`,
          [accountId, deviceId, Buffer.from(publicKey), Buffer.from(mac), now, now + LIMITS.linkTtlMs],
        );
        ctx.linkAccountLimiter.add(accountId);
      });
      return reply.code(204).send();
    },
  );

  app.get('/v1/link/requests', { onRequest: requireDevice }, async (req): Promise<LinkRequestsResponse> => {
    const { accountId, deviceId } = req.device;
    if (!(await isListed(ctx.pool, accountId, deviceId))) throw new ApiError('forbidden');
    const { rows } = await ctx.pool.query(
      `SELECT device_id, public_key, mac, created_at FROM link_requests
        WHERE account_id = $1 AND expires_at > $2
          AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = $1 AND link_requests.device_id = ANY(a.device_list_ids))
        ORDER BY created_at, device_id`,
      [accountId, ctx.now()],
    );
    return {
      requests: rows.map((r) => ({
        deviceId: r.device_id,
        publicKey: b64out(new Uint8Array(r.public_key)),
        mac: b64out(new Uint8Array(r.mac)),
        createdAt: Number(r.created_at),
      })),
    };
  });

  app.put<{ Params: { deviceId: string }; Body: PutLinkBundleRequest }>(
    '/v1/link/requests/:deviceId/bundle',
    { schema: { body: schemas.putLinkBundle }, bodyLimit: LINK_BUNDLE_BODY_LIMIT, onRequest: requireDevice },
    async (req, reply) => {
      const raw = req.params.deviceId;
      if (!DEVICE_ID_PARAM.test(raw) || Number(raw) > U32_MAX) throw new ApiError('invalid_request');
      const target = Number(raw);
      const bundle = b64in(req.body.bundle);
      if (bundle.length > LIMITS.maxLinkBundleBytes) throw new ApiError('too_large');
      await withTx(ctx.pool, async (tx) => {
        await lockCaller(tx, req.device);
        if (!(await isListed(tx, req.device.accountId, req.device.deviceId))) throw new ApiError('forbidden');
        // A valid id above the column range names no row.
        if (target > INT32_MAX) throw new ApiError('not_found');
        const done = await tx.query(
          `UPDATE link_requests SET bundle = $3
            WHERE account_id = $1 AND device_id = $2 AND expires_at > $4`,
          [req.device.accountId, target, Buffer.from(bundle), ctx.now()],
        );
        if (done.rowCount !== 1) throw new ApiError('not_found');
      });
      return reply.code(204).send();
    },
  );

  app.get('/v1/link/bundle', { onRequest: requireDevice }, async (req): Promise<LinkBundleResponse> => {
    const { rows } = await ctx.pool.query(
      `SELECT bundle FROM link_requests
        WHERE account_id = $1 AND device_id = $2 AND expires_at > $3 AND bundle IS NOT NULL`,
      [req.device.accountId, req.device.deviceId, ctx.now()],
    );
    const row = rows[0];
    if (row === undefined) throw new ApiError('not_found');
    return { bundle: b64out(new Uint8Array(row.bundle)) };
  });
}
