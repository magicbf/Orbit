import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { CryptoError, verifyDeviceList, verifyPreKeyBundle, type Bytes } from '@orbit/crypto';
import {
  normalizeUsername,
  schemas,
  type ConfirmAccountRequest,
  type CreateAccountRequest,
  type CreateAccountResponse,
  type SessionResponse,
} from '@orbit/protocol';
import { consumeTotp, createDevice, isUsernameRetired, validateDeviceKeys, type ValidatedDeviceKeys } from '../accounts';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { ipPrefix } from '../ratelimit';
import { decryptTotpSecret, encryptTotpSecret, recoveryVerifier } from '../secrets';
import { base32Encode, generateTotpSecret, matchTotp, otpauthUri } from '../totp';
import { b64in } from '../wire';

/** Postgres SQLSTATE for a unique-constraint violation. */
const UNIQUE_VIOLATION = '23505';

const BACKUP_VERSION_BYTE = 0x01;
const BACKUP_MIN_BYTES = 41;
const BACKUP_MAX_BYTES = 4 * 1024 * 1024;

/** Runs a crypto check; a failed signature is `bad_signature`, any other crypto error a malformed request. */
function checkSignature(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    if (err instanceof CryptoError) {
      throw new ApiError(err.code === 'bad_signature' ? 'bad_signature' : 'invalid_request');
    }
    throw err;
  }
}

/**
 * Everything about a confirm request that can be checked without side effects: shapes,
 * lengths, and both signatures against the account's identity key. Returns the decoded
 * device-list signature and backup box for storage.
 */
function validateConfirm(
  body: ConfirmAccountRequest,
  username: string,
  identityKey: Bytes,
): { listSignature: Bytes; backup: Bytes; deviceKeys: ValidatedDeviceKeys } {
  const deviceKeys = validateDeviceKeys({
    signedPreKey: body.signedPreKey,
    oneTimePreKeys: body.oneTimePreKeys,
  });
  const spk = deviceKeys.signedPreKey as NonNullable<ValidatedDeviceKeys['signedPreKey']>;
  const list = body.signedDeviceList;
  const listSignature = b64in(list.signature, 64);
  const backup = b64in(body.backup);
  if (
    backup[0] !== BACKUP_VERSION_BYTE ||
    backup.length < BACKUP_MIN_BYTES ||
    backup.length > BACKUP_MAX_BYTES
  ) {
    throw new ApiError('invalid_request');
  }

  // The first list is version 1 and names exactly device 1, for this account's own name.
  if (list.username !== username || list.version !== 1 || list.deviceIds.length !== 1 || list.deviceIds[0] !== 1) {
    throw new ApiError('invalid_request');
  }
  checkSignature(() =>
    verifyPreKeyBundle({
      identityKey,
      signedPreKeyId: spk.id,
      signedPreKey: spk.publicKey,
      signedPreKeySignature: spk.signature,
    }),
  );
  checkSignature(() => {
    verifyDeviceList(
      identityKey,
      { list: { username: list.username, version: list.version, deviceIds: list.deviceIds }, signature: listSignature },
      1,
    );
  });
  return { listSignature, backup, deviceKeys };
}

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
  app.post<{ Body: ConfirmAccountRequest }>(
    '/v1/accounts/confirm',
    { schema: { body: schemas.confirmAccount } },
    async (req): Promise<SessionResponse> => {
      const body = req.body;
      // An input that is not a valid username is an unknown account, not a 400: the answer
      // must not reveal which names exist or what shapes are valid.
      const username = normalizeUsername(body.username);
      const failKey = username ?? body.username;
      const prefix = ipPrefix(req.ip);

      const attempt = ctx.failures.begin(failKey, prefix);
      if (attempt.limited) throw new ApiError('rate_limited', attempt.retryAfterSeconds);
      const { ticket } = attempt;
      // Every way out settles the ticket: `fail` records, anything else releases it.
      try {
        const authKey = b64in(body.authKey, 32);
        const fail = (): never => {
          ticket.fail();
          throw new ApiError('invalid_credentials');
        };

        // Live means pending and not yet expired; the sweeper and sign-up treat `<= now` as expired.
        const { rows } =
          username === null
            ? { rows: [] }
            : await ctx.pool.query(
                `SELECT id, identity_key, password_verifier, kdf_salt, kdf_ops, kdf_mem, totp_secret_enc
                   FROM accounts WHERE username = $1 AND state = 'pending' AND pending_expires_at > $2`,
                [username, ctx.now()],
              );
        const account = rows[0];

        // One password hash whether or not the account exists.
        const passwordOk = await ctx.credentials.check(
          account === undefined
            ? null
            : {
                password_verifier: new Uint8Array(account.password_verifier),
                kdf_salt: new Uint8Array(account.kdf_salt),
                kdf_ops: account.kdf_ops,
                kdf_mem: account.kdf_mem,
              },
          authKey,
        );
        if (account === undefined || !passwordOk) return fail();

        // Only after the password: a read-only check of the code, so a wrong code is a 401
        // whatever else is wrong with the request. The step is consumed later, in the transaction.
        const totpSecret = decryptTotpSecret(ctx.keys, account.id, new Uint8Array(account.totp_secret_enc));
        if (matchTotp(totpSecret, body.code, ctx.now()) === null) return fail();

        // Nothing above or in this call has changed anything yet. A request that is malformed or
        // badly signed is rejected here, so it neither consumes the code nor touches the account.
        const identityKey = new Uint8Array(account.identity_key);
        const { listSignature, backup, deviceKeys } = validateConfirm(body, username as string, identityKey);

        const now = ctx.now();
        const session = await withTx(ctx.pool, async (tx) => {
          // Consuming the code row-locks the account, so a parallel confirm with the same code
          // waits here and then fails the step comparison.
          if (!(await consumeTotp(tx, account.id, totpSecret, body.code, now))) return null;
          const activated = await tx.query(
            `UPDATE accounts SET state = 'active', pending_expires_at = NULL,
                    device_list_version = 1, device_list_ids = '{1}', device_list_signature = $2,
                    backup = $3, backup_version = 1
              WHERE id = $1 AND state = 'pending' AND pending_expires_at > $4`,
            [account.id, Buffer.from(listSignature), Buffer.from(backup), now],
          );
          if (activated.rowCount !== 1) return null;
          return createDevice(tx, ctx, account.id, deviceKeys);
        });
        if (session === null) return fail();
        return { token: session.token, deviceId: session.deviceId };
      } finally {
        ticket.release();
      }
    },
  );
}
