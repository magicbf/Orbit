import type { FastifyInstance } from 'fastify';
import { verifyDeviceList } from '@orbit/crypto';
import {
  schemas,
  type DevicesResponse,
  type PutDeviceListResponse,
  type SignedDeviceListWire,
} from '@orbit/protocol';
import { checkSignature, loadIdentityKey, lockCaller } from '../accounts';
import { requireDevice } from '../app';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { b64in, b64out } from '../wire';

/** Device ids are allocated from an `int` column, so no device row has a larger id. */
const INT32_MAX = 2_147_483_647;
/** A canonical decimal 0 .. 2^32-1: no sign, space, leading zero or other garbage. */
const DEVICE_ID_PARAM = /^(?:0|[1-9][0-9]{0,9})$/;
const U32_MAX = 4_294_967_295;

export async function registerDeviceRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.get('/v1/devices', { onRequest: requireDevice }, async (req): Promise<DevicesResponse> => {
    const { accountId, username } = req.device;
    const devices = await ctx.pool.query('SELECT id, created_at FROM devices WHERE account_id = $1 ORDER BY id', [
      accountId,
    ]);
    const acct = await ctx.pool.query(
      'SELECT device_list_version, device_list_ids, device_list_signature FROM accounts WHERE id = $1',
      [accountId],
    );
    const row = acct.rows[0];
    const stored = row !== undefined && row.device_list_signature !== null;
    return {
      devices: devices.rows.map((d) => ({ id: d.id, createdAt: d.created_at })),
      deviceList: stored
        ? {
            username,
            version: row.device_list_version,
            deviceIds: row.device_list_ids,
            signature: b64out(new Uint8Array(row.device_list_signature)),
          }
        : null,
      deviceListVersion: row?.device_list_version ?? 0,
    };
  });

  app.delete<{ Params: { id: string } }>('/v1/devices/:id', { onRequest: requireDevice }, async (req, reply) => {
    const raw = req.params.id;
    if (!DEVICE_ID_PARAM.test(raw) || Number(raw) > U32_MAX) throw new ApiError('invalid_request');
    const id = Number(raw);
    const removed = await withTx(ctx.pool, async (tx) => {
      // A caller whose own device is gone (removed, or every device replaced by a recovery
      // reset) deletes nothing: 401. Holding the account lock also orders this deletion with
      // the other writes that check their caller's device.
      await lockCaller(tx, req.device);
      // A valid id above the column range names no row; skipping the query keeps it a plain 204.
      // The primary key is (account_id, id): another account's device with this id is never touched.
      // Its one-time prekeys go with it (ON DELETE CASCADE), and its token is its row.
      if (id > INT32_MAX) return false;
      const deleted = await tx.query('DELETE FROM devices WHERE account_id = $1 AND id = $2', [req.device.accountId, id]);
      return deleted.rowCount === 1;
    });
    // After the commit, and only if a row went: a rollback or a repeat of a removal closes nothing.
    // The notifier never throws.
    if (removed) ctx.notifier.close(req.device.accountId, id, 'revoked');
    return reply.code(204).send();
  });

  app.put<{ Body: SignedDeviceListWire }>(
    '/v1/device-list',
    { schema: { body: schemas.putDeviceList }, onRequest: requireDevice },
    async (req): Promise<PutDeviceListResponse> => {
      const body = req.body;
      const { accountId, username } = req.device;
      // The list must be this account's own, under its stored (lowercase) name.
      if (body.username !== username) throw new ApiError('bad_signature');
      const signature = b64in(body.signature, 64);
      const identityKey = await loadIdentityKey(ctx.pool, accountId);
      let verified: { version: number; deviceIds: number[] } | undefined;
      checkSignature(() => {
        verified = verifyDeviceList(
          identityKey,
          { list: { username: body.username, version: body.version, deviceIds: body.deviceIds }, signature },
          0,
        );
      });
      const { version, deviceIds } = verified as NonNullable<typeof verified>;
      // No device row has an id above the column range (and the stored list is an int[]).
      if (deviceIds.some((id) => id > INT32_MAX)) throw new ApiError('unknown_device');

      await withTx(ctx.pool, async (tx) => {
        // A token revoked since authentication publishes no list.
        await lockCaller(tx, req.device);
        // The compare-and-set: only the writer that still sees `version - 1` (under the same
        // identity key) wins; a racing writer waits on the row lock, re-checks and matches nothing.
        const cas = await tx.query(
          `UPDATE accounts SET device_list_version = $2, device_list_ids = $3, device_list_signature = $4
            WHERE id = $1 AND state = 'active' AND device_list_version = $5 AND identity_key = $6`,
          [accountId, version, deviceIds, Buffer.from(signature), version - 1, Buffer.from(identityKey)],
        );
        if (cas.rowCount !== 1) throw new ApiError('stale_device_list');
        // Every id must be one of this account's devices. The share locks keep a concurrent
        // DELETE of a listed device waiting until this commits, so the check cannot go stale.
        // A throw rolls the update back, so a rejected list never burns its version.
        // ORDER BY id: every multi-row locker of device rows takes them in id order (sends do), so
        // two of them can never wait on each other.
        const rows = await tx.query(
          'SELECT id FROM devices WHERE account_id = $1 AND id = ANY($2::int[]) ORDER BY id FOR SHARE',
          [accountId, deviceIds],
        );
        if (rows.rows.length !== deviceIds.length) throw new ApiError('unknown_device');
      });
      return { version };
    },
  );
}
