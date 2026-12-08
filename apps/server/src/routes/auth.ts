import type { FastifyInstance } from 'fastify';
import {
  LIMITS,
  normalizeUsername,
  schemas,
  type LoginRequest,
  type SaltRequest,
  type SaltResponse,
  type SessionResponse,
} from '@orbit/protocol';
import { consumeTotp, createDevice } from '../accounts';
import { withTx } from '../db';
import { ApiError } from '../errors';
import { ipPrefix } from '../ratelimit';
import { decryptTotpSecret, fakeSalt } from '../secrets';
import { matchTotp } from '../totp';
import { b64in, b64out } from '../wire';

/**
 * The key a username is throttled and given a fake salt under: the normalized name, or for
 * input that is not a valid username its raw spelling with ASCII letters lowercased, so
 * invalid names are counted and answered like unknown ones. ASCII only: Unicode lowercasing
 * maps U+212A KELVIN SIGN to `k`, which would make an invalid name share a key with a real one.
 */
export function nameKey(input: string): string {
  return normalizeUsername(input) ?? input.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Whether two reads of an account row hold the same password verifier and TOTP secret. */
function sameCredentials(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const bytes = ['password_verifier', 'kdf_salt', 'totp_secret_enc'] as const;
  return (
    bytes.every((k) => Buffer.compare(a[k] as Buffer, b[k] as Buffer) === 0) &&
    a['kdf_ops'] === b['kdf_ops'] &&
    a['kdf_mem'] === b['kdf_mem']
  );
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.post<{ Body: SaltRequest }>(
    '/v1/auth/salt',
    {
      schema: { body: schemas.salt },
      // Counts every request that reaches the route, including malformed ones; a request
      // that is turned away is not recorded again.
      onRequest: async (req) => {
        const key = ipPrefix(req.ip);
        if (ctx.saltLimiter.isLimited(key)) throw new ApiError('rate_limited', ctx.saltLimiter.retryAfterSeconds(key));
        ctx.saltLimiter.add(key);
      },
    },
    async (req): Promise<SaltResponse> => {
      const name = nameKey(req.body.username);
      // Only an active account has a real salt; unknown, pending, retired and syntactically
      // invalid names all get the fake one, with the same 200. An invalid name is never sent to
      // the database: it cannot match a row, and a NUL character in it would be an error there.
      const { rows } =
        normalizeUsername(req.body.username) === null
          ? { rows: [] }
          : await ctx.pool.query(`SELECT salt FROM accounts WHERE username = $1 AND state = 'active'`, [name]);
      const stored: Uint8Array | undefined = rows[0]?.salt;
      return { salt: b64out(stored === undefined ? fakeSalt(ctx.keys, name) : new Uint8Array(stored)) };
    },
  );

  app.post<{ Body: LoginRequest }>(
    '/v1/login',
    { schema: { body: schemas.login } },
    async (req): Promise<SessionResponse> => {
      const body = req.body;
      // A string that is not a valid username is an unknown account, not a 400.
      const username = normalizeUsername(body.username);
      const failKey = nameKey(body.username);
      const prefix = ipPrefix(req.ip);

      const attempt = ctx.failures.begin(failKey, prefix);
      if (attempt.limited) throw new ApiError('rate_limited', attempt.retryAfterSeconds);
      const { ticket } = attempt;
      // Every way out settles the ticket: `fail` records, anything else releases it.
      try {
        const authKey = b64in(body.authKey, LIMITS.keyBytes);
        const fail = (): never => {
          ticket.fail();
          throw new ApiError('invalid_credentials');
        };

        const { rows } =
          username === null
            ? { rows: [] }
            : await ctx.pool.query(
                `SELECT id, password_verifier, kdf_salt, kdf_ops, kdf_mem, totp_secret_enc
                   FROM accounts WHERE username = $1 AND state = 'active'`,
                [username],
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

        // The clock is read once, so the code check and the step recorded with it agree.
        const now = ctx.now();
        const totpSecret = decryptTotpSecret(ctx.keys, account.id, new Uint8Array(account.totp_secret_enc));
        // Read-only first, so a wrong code takes no lock; the step is consumed in the transaction.
        if (matchTotp(totpSecret, body.code, now) === null) return fail();

        const session = await withTx(ctx.pool, async (tx) => {
          // Locks the account row until commit, so two logins for it run one after the other:
          // the device count below cannot go stale, and a parallel login with the same code
          // waits here and then fails the step comparison.
          const locked = await tx.query(
            `SELECT password_verifier, kdf_salt, kdf_ops, kdf_mem, totp_secret_enc
               FROM accounts WHERE id = $1 AND state = 'active' FOR UPDATE`,
            [account.id],
          );
          const current = locked.rows[0];
          if (current === undefined) return null;
          // The password and code were checked against values read before the lock. A recovery
          // reset (or password change) that committed meanwhile replaced them; then the checks
          // above proved nothing and the login fails like a wrong password.
          if (!sameCredentials(account, current)) return null;
          if (!(await consumeTotp(tx, account.id, totpSecret, body.code, now))) return null;
          const count = await tx.query('SELECT count(*)::int AS n FROM devices WHERE account_id = $1', [account.id]);
          // Thrown inside the transaction, so the code is not consumed by a login that creates nothing.
          if (count.rows[0].n >= LIMITS.maxDevices) throw new ApiError('too_many_devices');
          return createDevice(tx, ctx, account.id);
        });
        if (session === null) return fail();
        return { token: session.token, deviceId: session.deviceId };
      } finally {
        ticket.release();
      }
    },
  );
}
