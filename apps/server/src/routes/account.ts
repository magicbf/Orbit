import type { FastifyInstance } from 'fastify';
import {
  LIMITS,
  schemas,
  type PutPasswordRequest,
  type PutRecoveryRequest,
  type VersionResponse,
} from '@orbit/protocol';
import type { Bytes } from '@orbit/crypto';
import { decodeBackup } from '../accounts';
import { requireDevice } from '../app';
import { ApiError } from '../errors';
import { ipPrefix } from '../ratelimit';
import { recoveryVerifier } from '../secrets';
import { b64in } from '../wire';
import { BACKUP_BODY_LIMIT, checkBaseVersion } from './backup';

export async function registerAccountRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  /**
   * Checks `currentAuthKey` against the caller's own account, under the failure guard keyed by
   * the caller's (already normalized, ASCII) username. A wrong key is recorded as a failure and
   * is `401`; `then` runs with the account's current verifier while the ticket is still held,
   * and the ticket is released on every other way out.
   */
  async function withCurrentKey<T>(
    req: { device: { accountId: string; username: string }; ip: string },
    currentAuthKey: Bytes,
    then: (verifier: Uint8Array, fail: () => never) => Promise<T>,
  ): Promise<T> {
    const attempt = ctx.failures.begin(req.device.username, ipPrefix(req.ip));
    if (attempt.limited) throw new ApiError('rate_limited', attempt.retryAfterSeconds);
    const { ticket } = attempt;
    try {
      const fail = (): never => {
        ticket.fail();
        throw new ApiError('invalid_credentials');
      };
      const { rows } = await ctx.pool.query(
        `SELECT password_verifier, kdf_salt, kdf_ops, kdf_mem FROM accounts WHERE id = $1 AND state = 'active'`,
        [req.device.accountId],
      );
      const account = rows[0];
      if (account === undefined) return fail();
      const verifier = new Uint8Array(account.password_verifier);
      const ok = await ctx.credentials.check(
        {
          password_verifier: verifier,
          kdf_salt: new Uint8Array(account.kdf_salt),
          kdf_ops: account.kdf_ops,
          kdf_mem: account.kdf_mem,
        },
        currentAuthKey,
      );
      if (!ok) return fail();
      return await then(verifier, fail);
    } finally {
      ticket.release();
    }
  }

  app.put<{ Body: PutPasswordRequest }>(
    '/v1/password',
    { schema: { body: schemas.putPassword }, onRequest: requireDevice },
    async (req, reply) => {
      const currentAuthKey = b64in(req.body.currentAuthKey, LIMITS.keyBytes);
      const newSalt = b64in(req.body.newSalt, LIMITS.saltBytes);
      const newAuthKey = b64in(req.body.newAuthKey, LIMITS.keyBytes);

      await withCurrentKey(req, currentAuthKey, async (currentVerifier, fail) => {
        // Hashed before the write, so the update itself is one statement.
        const next = await ctx.credentials.makeVerifier(newAuthKey);
        // Compare-and-set on the verifier that was just checked: of two changes made against the
        // same current key, the second waits on the row lock, sees the new verifier and matches
        // nothing. Its key is no longer the current one, so it is answered like a wrong key.
        const cas = await ctx.pool.query(
          `UPDATE accounts SET salt = $2, password_verifier = $3, kdf_salt = $4, kdf_ops = $5, kdf_mem = $6
            WHERE id = $1 AND state = 'active' AND password_verifier = $7`,
          [
            req.device.accountId,
            Buffer.from(newSalt),
            Buffer.from(next.password_verifier),
            Buffer.from(next.kdf_salt),
            next.kdf_ops,
            next.kdf_mem,
            Buffer.from(currentVerifier),
          ],
        );
        if (cas.rowCount !== 1) fail();
      });
      // Device tokens are rows of their own: no other device is signed out.
      return reply.code(204).send();
    },
  );

  app.put<{ Body: PutRecoveryRequest }>(
    '/v1/recovery',
    // The request carries a backup, so it gets the same room as PUT /v1/backup.
    { schema: { body: schemas.putRecovery }, bodyLimit: BACKUP_BODY_LIMIT, onRequest: requireDevice },
    async (req): Promise<VersionResponse> => {
      const currentAuthKey = b64in(req.body.currentAuthKey, LIMITS.keyBytes);
      const newRecoveryAuthKey = b64in(req.body.newRecoveryAuthKey, LIMITS.keyBytes);
      const box = decodeBackup(req.body.backup);
      checkBaseVersion(req.body.baseVersion);

      return withCurrentKey(req, currentAuthKey, async () => {
        // No CAS on the password verifier: recovery touches only recovery_verifier/backup/backup_version and a
        // password change only salt/password_verifier/kdf_*, so any interleaving equals the serial order
        // "recovery, then password change".
        // One statement, so verifier and backup change together or not at all: when the backup
        // compare-and-set matches no row, the verifier is untouched.
        const cas = await ctx.pool.query(
          `UPDATE accounts SET recovery_verifier = $2, backup = $3, backup_version = backup_version + 1
            WHERE id = $1 AND state = 'active' AND backup_version = $4
        RETURNING backup_version`,
          [
            req.device.accountId,
            Buffer.from(recoveryVerifier(newRecoveryAuthKey)),
            Buffer.from(box),
            req.body.baseVersion,
          ],
        );
        const row = cas.rows[0];
        if (row === undefined) throw new ApiError('version_conflict');
        return { version: row.backup_version };
      });
    },
  );
}
