import type { FastifyInstance } from 'fastify';
import { schemas, type BackupResponse, type PutBackupRequest, type VersionResponse } from '@orbit/protocol';
import { decodeBackup, lockCaller } from '../accounts';
import { requireDevice } from '../app';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { b64out } from '../wire';

/** 6 MiB: a 4 MiB box is 5 592 406 base64url characters, plus the JSON around it. */
export const BACKUP_BODY_LIMIT = 6_291_456;

/**
 * Versions are bigint columns that stay below 2^53, so a larger one cannot be current. Rejecting
 * it here keeps an out-of-range value away from the database, where it would be a 500.
 */
export function checkBaseVersion(baseVersion: number): void {
  if (!Number.isSafeInteger(baseVersion)) throw new ApiError('invalid_request');
}

export async function registerBackupRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.get('/v1/backup', { onRequest: requireDevice }, async (req): Promise<BackupResponse> => {
    const { rows } = await ctx.pool.query('SELECT backup, backup_version FROM accounts WHERE id = $1', [
      req.device.accountId,
    ]);
    const row = rows[0];
    // A token whose account vanished between authentication and here is just unauthenticated.
    if (row === undefined || row.backup === null) throw new ApiError('invalid_credentials');
    return { backup: b64out(new Uint8Array(row.backup)), version: row.backup_version };
  });

  app.put<{ Body: PutBackupRequest }>(
    '/v1/backup',
    { schema: { body: schemas.putBackup }, bodyLimit: BACKUP_BODY_LIMIT, onRequest: requireDevice },
    async (req): Promise<VersionResponse> => {
      const box = decodeBackup(req.body.backup);
      checkBaseVersion(req.body.baseVersion);
      return withTx(ctx.pool, async (tx) => {
        // A token revoked since authentication (recovery reset, device removal) writes nothing.
        await lockCaller(tx, req.device);
        // The compare-and-set, under the account lock: of two writers holding the same
        // baseVersion, the second waits, then sees the bumped version and matches nothing.
        const cas = await tx.query(
          `UPDATE accounts SET backup = $2, backup_version = backup_version + 1
            WHERE id = $1 AND state = 'active' AND backup_version = $3
        RETURNING backup_version`,
          [req.device.accountId, Buffer.from(box), req.body.baseVersion],
        );
        const row = cas.rows[0];
        if (row === undefined) throw new ApiError('version_conflict');
        return { version: row.backup_version };
      });
    },
  );
}
