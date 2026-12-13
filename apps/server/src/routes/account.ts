import type { FastifyInstance } from 'fastify';
import {
  LIMITS,
  schemas,
  type DeleteAccountRequest,
  type PutDeliveryTokenRequest,
  type PutPasswordRequest,
  type PutRecoveryRequest,
  type VersionResponse,
} from '@orbit/protocol';
import { sha256, type Bytes } from '@orbit/crypto';
import { consumeTotp, decodeBackup, lockCaller } from '../accounts';
import { requireDevice } from '../app';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { ipPrefix } from '../ratelimit';
import { decryptTotpSecret, recoveryVerifier, retiredNameHmac } from '../secrets';
import { matchTotp } from '../totp';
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
        await withTx(ctx.pool, async (tx) => {
          // A token revoked since authentication is a plain 401 (not a credential failure).
          await lockCaller(tx, req.device);
          // Compare-and-set on the verifier that was just checked: of two changes made against the
          // same current key, the second waits on the row lock, sees the new verifier and matches
          // nothing. Its key is no longer the current one, so it is answered like a wrong key.
          const cas = await tx.query(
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
        return withTx(ctx.pool, async (tx) => {
          // A token revoked since authentication (for example by a recovery reset that moved the
          // backup version to this request's baseVersion) installs no verifier.
          await lockCaller(tx, req.device);
          // One statement, so verifier and backup change together or not at all: when the backup
          // compare-and-set matches no row, the verifier is untouched.
          const cas = await tx.query(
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
      });
    },
  );

  app.put<{ Body: PutDeliveryTokenRequest }>(
    '/v1/account/delivery-token',
    { schema: { body: schemas.putDeliveryToken }, onRequest: requireDevice },
    async (req, reply) => {
      const token = b64in(req.body.token, LIMITS.deliveryTokenBytes);
      const { accountId } = req.device;
      await withTx(ctx.pool, async (tx) => {
        await lockCaller(tx, req.device);
        if (ctx.deliveryTokenLimiter.isLimited(accountId)) {
          throw new ApiError('rate_limited', ctx.deliveryTokenLimiter.retryAfterSeconds(accountId));
        }
        // Only the hash is stored; a new token replaces the old one for every sender.
        await tx.query(`UPDATE accounts SET delivery_token_hash = $2 WHERE id = $1 AND state = 'active'`, [
          accountId,
          Buffer.from(sha256(token)),
        ]);
        ctx.deliveryTokenLimiter.add(accountId);
      });
      return reply.code(204).send();
    },
  );

  app.delete<{ Body: DeleteAccountRequest }>(
    '/v1/account',
    { schema: { body: schemas.deleteAccount }, onRequest: requireDevice },
    async (req, reply) => {
      // Structure first: a malformed key is 400 before any hash or failure count.
      const authKey = b64in(req.body.authKey, LIMITS.keyBytes);
      const { code } = req.body;
      const { accountId, username } = req.device;

      await withCurrentKey(req, authKey, async (_verifier, fail) => {
        // The clock is read once, so the code check and the step recorded with it agree.
        const now = ctx.now();
        const found = await ctx.pool.query(`SELECT totp_secret_enc FROM accounts WHERE id = $1 AND state = 'active'`, [
          accountId,
        ]);
        if (found.rows[0] === undefined) return fail();
        const secret = decryptTotpSecret(ctx.keys, accountId, new Uint8Array(found.rows[0].totp_secret_enc));
        // Read-only first, so a wrong code takes no lock; the step is consumed in the transaction.
        if (matchTotp(secret, code, now) === null) return fail();

        await withTx(ctx.pool, async (tx) => {
          // Locks the account row until commit (and checks the caller's device is still there),
          // then re-reads the secret under the lock, so of two parallel deletions (or a deletion
          // and a recovery) the second waits and then sees the first: a plain 401.
          await lockCaller(tx, req.device);
          const locked = await tx.query('SELECT totp_secret_enc FROM accounts WHERE id = $1', [accountId]);
          const row = locked.rows[0];
          if (row === undefined) throw new ApiError('invalid_credentials');
          const lockedSecret = decryptTotpSecret(ctx.keys, accountId, new Uint8Array(row.totp_secret_enc));
          // A replayed step fails here; the throw rolls the transaction back, so nothing changes.
          if (!(await consumeTotp(tx, accountId, lockedSecret, code, now))) return fail();
          // Only the HMAC of the name is kept. The primary key cannot collide while the account
          // exists (sign-up refuses retired names); if it somehow does, the name is retired
          // already and the deletion still goes through, keeping the earlier retirement time.
          await tx.query(
            `INSERT INTO retired_usernames (name_hmac, retired_at) VALUES ($1, $2) ON CONFLICT (name_hmac) DO NOTHING`,
            [Buffer.from(retiredNameHmac(ctx.keys, username)), now],
          );
          // Devices, their tokens and one-time prekeys go by cascade. The device rows are locked in id
          // order first: the cascade would lock them in physical order, which could deadlock with a
          // send that locks the same rows by id.
          await tx.query('SELECT id FROM devices WHERE account_id = $1 ORDER BY id FOR UPDATE', [accountId]);
          await tx.query('DELETE FROM accounts WHERE id = $1', [accountId]);
        });
      });
      // Committed: the account and all its devices are gone. The notifier never throws.
      ctx.notifier.closeAccount(accountId, 'revoked');
      return reply.code(204).send();
    },
  );
}
