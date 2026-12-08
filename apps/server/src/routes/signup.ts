import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { normalizeUsername, schemas, type CreateAccountRequest, type CreateAccountResponse } from '@orbit/protocol';
import { isUsernameRetired } from '../accounts';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { ipPrefix } from '../ratelimit';
import { encryptTotpSecret, recoveryVerifier } from '../secrets';
import { base32Encode, generateTotpSecret, otpauthUri } from '../totp';
import { b64in } from '../wire';

/** Postgres SQLSTATE for a unique-constraint violation. */
const UNIQUE_VIOLATION = '23505';

export async function registerSignupRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.get('/v1/signup/challenge', async () => ctx.pow.issue());

  app.post<{ Body: CreateAccountRequest }>(
    '/v1/accounts',
    {
      schema: { body: schemas.createAccount },
      // Runs before the body is parsed and validated, so every request that reaches this
      // route counts, including malformed and oversized ones. A request that is turned away
      // is not recorded again, so a flood cannot extend its own lockout.
      onRequest: async (req) => {
        const key = ipPrefix(req.ip);
        if (ctx.signupLimiter.isLimited(key)) {
          throw new ApiError('rate_limited', ctx.signupLimiter.retryAfterSeconds(key));
        }
        ctx.signupLimiter.add(key);
      },
    },
    async (req): Promise<CreateAccountResponse> => {
      const body = req.body;
      const username = normalizeUsername(body.username);
      if (username === null) throw new ApiError('invalid_request');
      const salt = b64in(body.salt, 16);
      const authKey = b64in(body.authKey, 32);
      const recoveryAuthKey = b64in(body.recoveryAuthKey, 32);
      const identityKey = b64in(body.identityKey, 32);

      if (!ctx.pow.redeem(body.pow.challenge, body.pow.nonce)) throw new ApiError('invalid_pow');

      // Hashed for every request that got this far, so a taken name costs the same work
      // as a free one.
      const verifier = await ctx.credentials.makeVerifier(authKey);
      const accountId = randomUUID();
      const totpSecret = generateTotpSecret();
      const now = ctx.now();

      try {
        await withTx(ctx.pool, async (tx) => {
          if (await isUsernameRetired(tx, ctx.keys, username)) throw new ApiError('username_unavailable');
          await tx.query(
            `DELETE FROM accounts WHERE username = $1 AND state = 'pending' AND pending_expires_at <= $2`,
            [username, now],
          );
          await tx.query(
            `INSERT INTO accounts (id, username, state, pending_expires_at, salt, password_verifier,
               kdf_salt, kdf_ops, kdf_mem, recovery_verifier, identity_key, totp_secret_enc, created_at)
             VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              accountId,
              username,
              now + ctx.config.pendingTtlMs,
              Buffer.from(salt),
              Buffer.from(verifier.password_verifier),
              Buffer.from(verifier.kdf_salt),
              verifier.kdf_ops,
              verifier.kdf_mem,
              Buffer.from(recoveryVerifier(recoveryAuthKey)),
              Buffer.from(identityKey),
              Buffer.from(encryptTotpSecret(ctx.keys, accountId, totpSecret)),
              now,
            ],
          );
        });
      } catch (err) {
        // A concurrent sign-up for the same name won the unique index.
        if ((err as { code?: unknown } | null)?.code === UNIQUE_VIOLATION) {
          throw new ApiError('username_unavailable');
        }
        throw err;
      }

      const secret = base32Encode(totpSecret);
      return { totp: { secret, otpauthUri: otpauthUri(username, secret) } };
    },
  );
}
