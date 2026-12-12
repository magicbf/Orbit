import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { sha256, verifyDeviceList, verifyPreKeyBundle, type Bytes } from '@orbit/crypto';
import {
  LIMITS,
  normalizeUsername,
  schemas,
  type RecoveryFinishRequest,
  type RecoveryStartRequest,
  type RecoveryStartResponse,
  type SessionResponse,
} from '@orbit/protocol';
import {
  checkSignature,
  consumeTotp,
  createDevice,
  decodeBackup,
  validateDeviceKeys,
  type ValidatedDeviceKeys,
} from '../accounts';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { ipPrefix } from '../ratelimit';
import { decryptTotpSecret, encryptTotpSecret, recoveryVerifier } from '../secrets';
import { base32Encode, generateTotpSecret, matchTotp, otpauthUri } from '../totp';
import { b64in, b64out } from '../wire';
import { nameKey } from './auth';
import { BACKUP_BODY_LIMIT, checkBaseVersion } from './backup';

/**
 * Compared against when no active account matches, so both cases hash and compare alike.
 * Computed on first use: libsodium is only ready after `initCrypto()`, which runs after this
 * module is imported.
 */
let dummyVerifier: Bytes | undefined;
function dummyRecoveryVerifier(): Bytes {
  dummyVerifier ??= sha256(new TextEncoder().encode('Orbit_Server_DummyRecoveryVerifier_v1'));
  return dummyVerifier;
}

/**
 * Whether `recoveryAuthKey` matches the stored verifier. Both sides are hashed to 32 bytes and
 * compared with `timingSafeEqual`; with no stored verifier the key is compared against a fixed
 * dummy, so the work is the same and the answer is always false.
 */
function recoveryKeyMatches(stored: Uint8Array | undefined, recoveryAuthKey: Bytes): boolean {
  const candidate = sha256(recoveryVerifier(recoveryAuthKey));
  const expected = sha256(stored ?? dummyRecoveryVerifier());
  return timingSafeEqual(candidate, expected) && stored !== undefined;
}

/** What `finish` needs from the account row to check the request's versions and device id. */
interface FinishState {
  device_list_version: number;
  backup_version: number;
  next_device_id: number;
}

/** The request's list, backup version and the id the new device will get, against the account's state. */
function checkFinishState(body: RecoveryFinishRequest, state: FinishState): void {
  const list = body.signedDeviceList;
  if (list.version !== state.device_list_version + 1) throw new ApiError('stale_device_list');
  // Exactly the one new device, which gets the id the account's counter hands out next.
  if (list.deviceIds.length !== 1 || list.deviceIds[0] !== state.next_device_id) {
    throw new ApiError('invalid_request');
  }
  if (body.backupBaseVersion !== state.backup_version) throw new ApiError('version_conflict');
}

export async function registerRecoveryRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.post<{ Body: RecoveryStartRequest }>(
    '/v1/recovery/start',
    { schema: { body: schemas.recoveryStart } },
    async (req): Promise<RecoveryStartResponse> => {
      const body = req.body;
      // Structure first: a malformed key is 400 whatever the account.
      const recoveryAuthKey = b64in(body.recoveryAuthKey, LIMITS.keyBytes);
      // A string that is not a valid username is an unknown account, not a 400.
      const username = normalizeUsername(body.username);

      const attempt = ctx.failures.begin(nameKey(body.username), ipPrefix(req.ip));
      if (attempt.limited) throw new ApiError('rate_limited', attempt.retryAfterSeconds);
      const { ticket } = attempt;
      // Every way out settles the ticket: `fail` records, anything else releases it.
      try {
        const fail = (): never => {
          ticket.fail();
          throw new ApiError('invalid_credentials');
        };

        const { rows } =
          username === null
            ? { rows: [] }
            : await ctx.pool.query(
                `SELECT id, recovery_verifier FROM accounts WHERE username = $1 AND state = 'active'`,
                [username],
              );
        const account = rows[0];
        const stored: Uint8Array | undefined =
          account === undefined ? undefined : new Uint8Array(account.recovery_verifier);
        // Compared for every username (against the dummy when there is no active account), so
        // unknown, pending, retired and invalid names do the same work as a wrong key.
        const keyOk = recoveryKeyMatches(stored, recoveryAuthKey);
        if (!keyOk || account === undefined || username === null) return fail();

        const secret = generateTotpSecret();
        // One statement stores the pending secret and reads what the client needs, so the
        // versions returned belong together. The verifier is re-checked in it: a recovery code
        // replaced since the read above no longer matches.
        const updated = await ctx.pool.query(
          `UPDATE accounts SET pending_totp_secret_enc = $2
            WHERE id = $1 AND state = 'active' AND recovery_verifier = $3 AND backup IS NOT NULL
        RETURNING backup, backup_version, device_list_version, next_device_id`,
          [account.id, Buffer.from(encryptTotpSecret(ctx.keys, account.id, secret)), Buffer.from(stored as Uint8Array)],
        );
        const result = updated.rows[0];
        // No row also covers `backup IS NULL`, which cannot happen for an active account after
        // confirm; it is treated as a credential failure rather than a distinct answer.
        if (result === undefined) return fail();

        const base32 = base32Encode(secret);
        return {
          totp: { secret: base32, otpauthUri: otpauthUri(username, base32) },
          backup: b64out(new Uint8Array(result.backup)),
          backupVersion: result.backup_version,
          deviceListVersion: result.device_list_version,
          nextDeviceId: result.next_device_id,
        };
      } finally {
        ticket.release();
      }
    },
  );

  app.post<{ Body: RecoveryFinishRequest }>(
    '/v1/recovery/finish',
    // The request carries a backup, so it gets the same room as PUT /v1/backup.
    { schema: { body: schemas.recoveryFinish }, bodyLimit: BACKUP_BODY_LIMIT },
    async (req): Promise<SessionResponse> => {
      const body = req.body;
      const username = normalizeUsername(body.username);

      // Only cheap shape checks come before the guard (each is a 400 for every account); the
      // heavy decoding (backup, prekeys) waits until the caller has been counted and has shown
      // the recovery key and a valid code, so a non-owner cannot make the server do it unthrottled.
      const recoveryAuthKey = b64in(body.recoveryAuthKey, LIMITS.keyBytes);
      const newSalt = b64in(body.newSalt, LIMITS.saltBytes);
      const newAuthKey = b64in(body.newAuthKey, LIMITS.keyBytes);
      const list = body.signedDeviceList;
      const listSignature = b64in(list.signature, LIMITS.signatureBytes);
      checkBaseVersion(body.backupBaseVersion);
      checkBaseVersion(list.version);
      if (username !== null && list.username !== username) throw new ApiError('invalid_request');

      const attempt = ctx.failures.begin(nameKey(body.username), ipPrefix(req.ip));
      if (attempt.limited) throw new ApiError('rate_limited', attempt.retryAfterSeconds);
      const { ticket } = attempt;
      // Every way out settles the ticket: `fail` records, anything else releases it.
      try {
        const fail = (): never => {
          ticket.fail();
          throw new ApiError('invalid_credentials');
        };

        const { rows } =
          username === null
            ? { rows: [] }
            : await ctx.pool.query(
                `SELECT id, recovery_verifier, identity_key, pending_totp_secret_enc,
                        device_list_version, backup_version, next_device_id
                   FROM accounts WHERE username = $1 AND state = 'active'`,
                [username],
              );
        const account = rows[0];
        const stored: Uint8Array | undefined =
          account === undefined ? undefined : new Uint8Array(account.recovery_verifier);
        // Compared for every username (against the dummy when there is no active account).
        const keyOk = recoveryKeyMatches(stored, recoveryAuthKey);
        if (!keyOk || account === undefined) return fail();
        // No `start` yet (or a finished one): there is nothing to check the code against.
        if (account.pending_totp_secret_enc === null) return fail();

        // The clock is read once, so the code check and the step recorded with it agree.
        const now = ctx.now();
        const pending = decryptTotpSecret(ctx.keys, account.id, new Uint8Array(account.pending_totp_secret_enc));
        // Read-only here: a wrong code is a 401 that changes nothing, and the pending secret stays.
        if (matchTotp(pending, body.code, now) === null) return fail();

        // Past the recovery key and the code, nothing below counts as a credential failure
        // (the ticket is released). The heavy request decoding happens here, not before the guard.
        const deviceKeys: ValidatedDeviceKeys = validateDeviceKeys({
          signedPreKey: body.signedPreKey,
          oneTimePreKeys: body.oneTimePreKeys,
        });
        const spk = deviceKeys.signedPreKey as NonNullable<ValidatedDeviceKeys['signedPreKey']>;
        const backup = decodeBackup(body.backup);
        // The signatures depend only on the request and the (immutable) identity key. Checking
        // them and the versions here, before the password hash, keeps a bad request cheap.
        const identityKey = new Uint8Array(account.identity_key);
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
            0,
          );
        });
        checkFinishState(body, account);

        // Hashed before the transaction, so no row lock is held while the worker runs.
        const verifier = await ctx.credentials.makeVerifier(newAuthKey);

        const session = await withTx(ctx.pool, async (tx) => {
          // Everything above was read without a lock, so it is all read again under this one;
          // of two finishes (or a finish and a start) the second waits here and sees the first.
          // A throw below rolls back the whole transaction, the consumed TOTP step included.
          const locked = await tx.query(
            `SELECT recovery_verifier, pending_totp_secret_enc, device_list_version, backup_version, next_device_id
               FROM accounts WHERE id = $1 AND state = 'active' FOR UPDATE`,
            [account.id],
          );
          const state = locked.rows[0];
          const lockedKeyOk = recoveryKeyMatches(
            state === undefined ? undefined : new Uint8Array(state.recovery_verifier),
            recoveryAuthKey,
          );
          if (!lockedKeyOk || state === undefined) return fail();
          if (state.pending_totp_secret_enc === null) return fail();
          const lockedPending = decryptTotpSecret(
            ctx.keys,
            account.id,
            new Uint8Array(state.pending_totp_secret_enc),
          );
          if (!(await consumeTotp(tx, account.id, lockedPending, body.code, now))) return fail();
          checkFinishState(body, state);

          // Every device goes (and with it its token and one-time prekeys, by cascade); the
          // new one takes the id the counter hands out, which is never reused.
          // Locked in id order first (a plain DELETE locks in physical order, which could deadlock
          // with a send that locks the same rows by id).
          await tx.query('SELECT id FROM devices WHERE account_id = $1 ORDER BY id FOR UPDATE', [account.id]);
          await tx.query('DELETE FROM devices WHERE account_id = $1', [account.id]);
          const device = await createDevice(tx, ctx, account.id, deviceKeys);
          await tx.query(
            `UPDATE accounts SET salt = $2, password_verifier = $3, kdf_salt = $4, kdf_ops = $5, kdf_mem = $6,
                    totp_secret_enc = pending_totp_secret_enc, pending_totp_secret_enc = NULL,
                    device_list_version = $7, device_list_ids = $8, device_list_signature = $9,
                    backup = $10, backup_version = backup_version + 1,
                    delivery_token_hash = NULL
              WHERE id = $1`,
            [
              account.id,
              Buffer.from(newSalt),
              Buffer.from(verifier.password_verifier),
              Buffer.from(verifier.kdf_salt),
              verifier.kdf_ops,
              verifier.kdf_mem,
              list.version,
              [device.deviceId],
              Buffer.from(listSignature),
              Buffer.from(backup),
            ],
          );
          return device;
        });
        // Committed: every old device is gone and its token with it. The new device has no socket
        // yet, so every socket the account still has belongs to a revoked device.
        ctx.notifier.closeAccount(account.id, 'revoked');
        return { token: session.token, deviceId: session.deviceId };
      } finally {
        ticket.release();
      }
    },
  );
}
