import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DELIVERY_TOKEN_HEADER, LIMITS, normalizeUsername, schemas, type BundleResponse, type SendMessagesRequest } from '@orbit/protocol';
import { deliveryTokenMatches } from '../accounts';
import type { AppContext } from '../context';
import { ApiError } from '../errors';
import { ipPrefix, type SlidingWindowCounter } from '../ratelimit';
import { b64in } from '../wire';
import { fetchBundle } from './bundles';
import { BACKUP_BODY_LIMIT } from './backup';
import { sendToUsername } from './messages';

/** What a wrong, missing or malformed token (or an unknown name) costs the per-IP limit, in units. */
const WRONG_TOKEN_COST = 10;

/**
 * The gate every sealed request passes, before the body is parsed: no `Authorization` header,
 * the per-IP limit, then the delivery token of the named account. A request with a wrong,
 * missing or malformed token, an unknown or invalid name, or an account without a token gets the
 * one answer (`bad_delivery_token`) and is charged `WRONG_TOKEN_COST` units. Returns the
 * recipient's account id. Nothing here is logged.
 */
async function gate(ctx: AppContext, req: FastifyRequest, ipLimiter: SlidingWindowCounter): Promise<string> {
  // A sealed request must not identify its sender; a Bearer token here is a client bug.
  if (req.headers.authorization !== undefined) throw new ApiError('invalid_request');

  const ipKey = ipPrefix(req.ip);
  if (ipLimiter.isLimited(ipKey)) throw new ApiError('rate_limited', ipLimiter.retryAfterSeconds(ipKey));
  ipLimiter.add(ipKey);
  const reject = (): never => {
    ipLimiter.add(ipKey, WRONG_TOKEN_COST - 1);
    throw new ApiError('bad_delivery_token');
  };

  const header = req.headers[DELIVERY_TOKEN_HEADER];
  let token: Uint8Array | null = null;
  if (typeof header === 'string') {
    try {
      token = b64in(header, LIMITS.deliveryTokenBytes);
    } catch {
      token = null;
    }
  }
  const username = normalizeUsername((req.params as { username: string }).username);
  if (token === null || username === null) return reject();

  const res = await ctx.pool.query(`SELECT id, delivery_token_hash FROM accounts WHERE username = $1 AND state = 'active'`, [username]);
  const row = res.rows[0];
  // Always hash and compare, even with no account, so the two cases take the same work.
  if (!deliveryTokenMatches(row === undefined ? null : (row.delivery_token_hash as Buffer | null), token) || row === undefined) {
    return reject();
  }
  return row.id as string;
}

export async function registerSealedRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.post<{ Params: { username: string }; Body: SendMessagesRequest }>(
    '/v1/sealed/messages/:username',
    {
      schema: { body: schemas.sendMessages },
      bodyLimit: BACKUP_BODY_LIMIT,
      onRequest: async (req) => {
        const accountId = await gate(ctx, req, ctx.sealedSendIpLimiter);
        if (ctx.sealedRecipientLimiter.isLimited(accountId)) {
          throw new ApiError('rate_limited', ctx.sealedRecipientLimiter.retryAfterSeconds(accountId));
        }
        ctx.sealedRecipientLimiter.add(accountId);
      },
    },
    async (req, reply) => {
      // No sender, so no sender-keyed limiter and no distinct-target accounting.
      await sendToUsername(ctx, req, null, req.params.username, req.body, () => {});
      return reply.code(204).send();
    },
  );

  app.get<{ Params: { username: string } }>(
    '/v1/sealed/bundles/:username',
    { onRequest: async (req) => void (await gate(ctx, req, ctx.sealedBundleIpLimiter)) },
    async (req): Promise<BundleResponse> => {
      // The gate has already normalized this name once and found the account.
      return fetchBundle(ctx, null, normalizeUsername(req.params.username) as string);
    },
  );
}
