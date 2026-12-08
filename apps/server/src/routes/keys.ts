import type { FastifyInstance } from 'fastify';
import { verifyPreKeyBundle } from '@orbit/crypto';
import { LIMITS, schemas, type KeyCountResponse, type PutKeysRequest } from '@orbit/protocol';
import { checkSignature, loadIdentityKey, validateDeviceKeys } from '../accounts';
import { requireDevice } from '../app';
import type { Queryable } from '../db';
import { withTx } from '../db';
import { ApiError } from '../errors';

async function countOneTime(q: Queryable, accountId: string, deviceId: number): Promise<number> {
  const res = await q.query('SELECT count(*)::int AS n FROM one_time_prekeys WHERE account_id = $1 AND device_id = $2', [
    accountId,
    deviceId,
  ]);
  return res.rows[0].n;
}

export async function registerKeyRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.get('/v1/keys/count', { onRequest: requireDevice }, async (req): Promise<KeyCountResponse> => {
    const { accountId, deviceId } = req.device;
    return { oneTimePreKeys: await countOneTime(ctx.pool, accountId, deviceId) };
  });

  app.put<{ Body: PutKeysRequest }>(
    '/v1/keys',
    { schema: { body: schemas.putKeys }, onRequest: requireDevice },
    async (req): Promise<KeyCountResponse> => {
      const { accountId, deviceId } = req.device;
      // All structural and signature checks happen before the transaction.
      const keys = validateDeviceKeys(req.body);
      const spk = keys.signedPreKey;
      if (spk !== undefined) {
        const identityKey = await loadIdentityKey(ctx.pool, accountId);
        checkSignature(() =>
          verifyPreKeyBundle({
            identityKey,
            signedPreKeyId: spk.id,
            signedPreKey: spk.publicKey,
            signedPreKeySignature: spk.signature,
          }),
        );
      }
      const oneTime = keys.oneTimePreKeys;

      return withTx(ctx.pool, async (tx) => {
        // The device row lock serialises uploads for this device, so the stored-count check
        // below and the insert cannot interleave with another upload (or with a DELETE of it).
        // It also stands in for `lockCaller` here: a device removed since authentication, before
        // or while this waits, has no row to lock, so the upload is a 401 that stores nothing.
        // Only the device row is locked, never the account row, so this cannot deadlock with
        // the writers that lock accounts first.
        const locked = await tx.query('SELECT 1 FROM devices WHERE account_id = $1 AND id = $2 FOR UPDATE', [
          accountId,
          deviceId,
        ]);
        if (locked.rows.length !== 1) throw new ApiError('invalid_credentials');

        if (oneTime.length > 0) {
          const ids = oneTime.map((k) => k.id);
          const clash = await tx.query(
            'SELECT 1 FROM one_time_prekeys WHERE account_id = $1 AND device_id = $2 AND id = ANY($3::bigint[]) LIMIT 1',
            [accountId, deviceId, ids],
          );
          if (clash.rows.length > 0) throw new ApiError('duplicate_prekey');
          if ((await countOneTime(tx, accountId, deviceId)) + oneTime.length > LIMITS.maxOneTimePreKeysStored) {
            throw new ApiError('invalid_request');
          }
          await tx.query(
            `INSERT INTO one_time_prekeys (account_id, device_id, id, public_key)
             SELECT $1, $2, k.id, k.public_key FROM unnest($3::bigint[], $4::bytea[]) AS k(id, public_key)`,
            [accountId, deviceId, ids, oneTime.map((k) => Buffer.from(k.publicKey))],
          );
        }
        if (spk !== undefined) {
          await tx.query(
            `UPDATE devices SET signed_prekey_id = $3, signed_prekey = $4, signed_prekey_signature = $5
              WHERE account_id = $1 AND id = $2`,
            [accountId, deviceId, spk.id, Buffer.from(spk.publicKey), Buffer.from(spk.signature)],
          );
        }
        return { oneTimePreKeys: await countOneTime(tx, accountId, deviceId) };
      });
    },
  );
}
