import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyLoggerOptions,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { sha256 } from '@orbit/crypto';
import { ERROR_STATUS, type ErrorCode } from '@orbit/protocol';
import { sweepExpiredBlobs } from './blobs/sweep';
import { sweepExpiredLinkRequests, sweepExpiredPending, sweepUnlistedDevices } from './accounts';
import { createContext, type AppContext, type AppDeps } from './context';
import type { Pool } from './db';
import { ApiError } from './errors';
import { serveWeb } from './web';
import { BusyError, HasherUnavailableError } from './hasher';
import { sweepExpiredEnvelopes, sweepExpiredEphemeralEnvelopes } from './queue';
import { registerAccountRoutes } from './routes/account';
import { registerAuthRoutes } from './routes/auth';
import { registerBackupRoutes } from './routes/backup';
import { registerBlobRoutes } from './routes/blobs';
import { registerBundleRoutes } from './routes/bundles';
import { registerLinkRoutes } from './routes/link';
import { registerDeviceRoutes } from './routes/devices';
import { registerKeyRoutes } from './routes/keys';
import { registerIdentityRoutes } from './routes/identity';
import { registerMessageRoutes } from './routes/messages';
import { registerRecoveryRoutes } from './routes/recovery';
import { registerSealedRoutes } from './routes/sealed';
import { registerSignupRoutes } from './routes/signup';
import { registerWsRoutes } from './routes/ws';
import { b64in } from './wire';

export type { AppContext, AppDeps } from './context';

export interface DeviceAuth {
  accountId: string;
  deviceId: number;
  username: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }
  interface FastifyRequest {
    /** Set by `requireDevice`; only meaningful on routes that use it. */
    device: DeviceAuth;
  }
}

const BODY_LIMIT = 65536;
const MAX_PARAM_LENGTH = 16384;
const SWEEP_INTERVAL_MS = 60_000;
/** Typing signals live 10 s, so their expired rows are swept far more often than the rest. */
const EPHEMERAL_SWEEP_INTERVAL_MS = 5_000;
const WS_MAX_PAYLOAD = 8192;
/** How long a closing socket may wait for the peer's close frame before it is destroyed. */
const WS_CLOSE_TIMEOUT_MS = 5000;
/** A session token is 32 bytes: 43 unpadded base64url characters. */
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Only short, code-shaped values (SQLSTATE, Node and Fastify codes) are ever logged. */
const SAFE_CODE = /^[A-Za-z0-9_]{1,64}$/;

/**
 * Defence in depth: whatever logs a request, reply or error object gets only these
 * fields, never the URL, headers, address, body or message.
 */
const SERIALIZERS = {
  req: (req: { method?: string; routeOptions?: { url?: string } }) => ({
    method: req.method,
    route: req.routeOptions?.url ?? null,
  }),
  res: (res: { statusCode?: number }) => ({ status: res.statusCode }),
  err: (err: unknown) => ({ code: safeCode(err) }),
} as unknown as NonNullable<FastifyLoggerOptions['serializers']>;

function sendError(reply: FastifyReply, code: ErrorCode, retryAfterSeconds?: number): FastifyReply {
  if (retryAfterSeconds !== undefined) reply.header('retry-after', String(retryAfterSeconds));
  return reply.code(ERROR_STATUS[code]).send({ error: code });
}

/**
 * Authenticates a session token (43 base64url characters) against the device rows of active
 * accounts by `SHA-256(token)`. Anything malformed or unknown is `null`; no case is told apart.
 */
export async function authenticateToken(pool: Pool, token: string): Promise<DeviceAuth | null> {
  if (typeof token !== 'string' || !TOKEN.test(token)) return null;
  let raw: Uint8Array;
  try {
    raw = b64in(token, 32);
  } catch {
    return null;
  }
  const { rows } = await pool.query(
    `SELECT d.account_id, d.id, a.username
       FROM devices d JOIN accounts a ON a.id = d.account_id
      WHERE d.token_hash = $1 AND a.state = 'active'`,
    [Buffer.from(sha256(raw))],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return { accountId: row.account_id, deviceId: row.id, username: row.username };
}

/**
 * preHandler: authenticates `Authorization: Bearer <token>` with `authenticateToken`.
 * Anything else is `ApiError('invalid_credentials')`.
 */
export async function requireDevice(req: FastifyRequest): Promise<void> {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? BEARER.exec(header) : null;
  if (match === null) throw new ApiError('invalid_credentials');
  const device = await authenticateToken(req.server.ctx.pool, match[1] as string);
  if (device === null) throw new ApiError('invalid_credentials');
  req.device = device;
}

/**
 * `trustProxy` for N trusted proxy hops: the socket address and the N-1 rightmost
 * `X-Forwarded-For` entries are trusted, so `req.ip` is the entry N hops from the right, which a
 * client cannot forge as long as the N proxies append to the header. 0 is off: the socket address.
 * A function, because this Fastify version ignores a plain hop count (it fails closed).
 */
function trustHops(hops: number): false | ((address: string, hop: number) => boolean) {
  return hops > 0 ? (_address, hop) => hop < hops : false;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const ctx = createContext(deps);
  const app = Fastify({
    trustProxy: trustHops(deps.config.trustProxy),
    bodyLimit: BODY_LIMIT,
    // Path parameters up to the longest request line Node accepts (16 KiB of headers) reach their
    // handlers: a long username is a 404 like any other name nobody holds, not a routing error.
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
    // Request ids are generated here, never taken from a client header.
    requestIdHeader: false,
    // The built-in request/response lines carry the URL (with query string) and the
    // client address, and the default error log carries the message; all are off. One
    // redacted line per request is written in onResponse instead.
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: 'requestId' }),
    logger: {
      level: 'info',
      stream: deps.logStream ?? process.stdout,
      // No hostname or pid: nothing in a log line comes from outside the fixed fields.
      base: null,
      serializers: SERIALIZERS,
    },
    // Errors raised before routing (malformed percent-encoding, over-long params) would
    // otherwise get Fastify's own body, which echoes the path.
    // onResponse does not run for these, so the request line is written here, with no route.
    frameworkErrors: (err, req, reply) => {
      const code = err.code === 'FST_ERR_ASYNC_CONSTRAINT' ? 'internal' : 'invalid_request';
      req.log.info({ method: req.method, route: null, status: ERROR_STATUS[code] }, 'request');
      return sendError(reply, code);
    },
    ajv: {
      // Strict validation: no type coercion, no silently dropped or defaulted fields.
      customOptions: { coerceTypes: false, removeAdditional: false, useDefaults: false },
    },
  });

  app.decorate('ctx', ctx);
  app.decorateRequest('device', null as unknown as DeviceAuth);

  // Only JSON bodies are accepted; other media types fail as 415 and map to invalid_request.
  app.removeContentTypeParser('text/plain');

  await app.register(cors, {
    origin: deps.config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Orbit-Delivery-Token'],
  });

  // Frames are at most 8 KiB (larger ones fail at the protocol level, 1009). On shutdown every
  // live socket is terminated, not asked to close: a peer that never answers would hold it open.
  await app.register(websocket, {
    // `closeTimeout` is a ws 8.23 option that @types/ws 8.18 does not declare yet.
    options: {
      maxPayload: WS_MAX_PAYLOAD,
      closeTimeout: deps.config.ws.closeTimeoutMs ?? WS_CLOSE_TIMEOUT_MS,
    } as { maxPayload: number },
    preClose(done) {
      for (const client of this.websocketServer.clients) client.terminate();
      this.websocketServer.close(() => done());
    },
    errorHandler(err, socket) {
      // Mostly client-caused (oversized frame, bad UTF-8, reset): never an error-level line.
      app.log.warn({ code: safeCode(err) }, 'websocket error');
      socket.terminate();
    },
  });

  app.addHook('onResponse', async (req, reply) => {
    req.log.info(
      {
        method: req.method,
        route: req.routeOptions.url ?? null,
        status: reply.statusCode,
        latency: Math.round(reply.elapsedTime * 10) / 10,
      },
      'request',
    );
  });

  const web = deps.web;
  app.setNotFoundHandler((req, reply) => {
    const isApi = req.url === '/v1' || req.url.startsWith('/v1/') || req.url.startsWith('/v1?');
    if (web !== undefined && !isApi && (req.method === 'GET' || req.method === 'HEAD')) {
      return serveWeb(web, req, reply);
    }
    return reply.code(404).send({ error: 'invalid_request' });
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof ApiError) return sendError(reply, err.code, err.retryAfterSeconds);
    if (err instanceof BusyError || err instanceof HasherUnavailableError) return sendError(reply, 'busy');
    const e = err as { validation?: unknown; statusCode?: unknown };
    if (e.validation !== undefined) return sendError(reply, 'invalid_request');
    const status = typeof e.statusCode === 'number' ? e.statusCode : 500;
    if (status === 413) return sendError(reply, 'too_large');
    // Fastify's own client errors: malformed JSON, unsupported media type, bad content-length.
    if (status >= 400 && status < 500) return sendError(reply, 'invalid_request');
    req.log.error({ code: safeCode(err) }, 'internal error');
    return sendError(reply, 'internal');
  });

  app.get('/v1/health', async () => ({ ok: true }));

  // Expired pending accounts are also replaced on demand at sign-up; this just keeps the table small.
  const sweeper = setInterval(() => {
    sweepExpiredPending(ctx.pool, ctx.now()).catch((err: unknown) => {
      app.log.error({ code: safeCode(err) }, 'pending sweep failed');
    });
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();
  const envelopeSweeper = setInterval(() => {
    sweepExpiredEnvelopes(ctx.pool, ctx.now()).catch((err: unknown) => {
      app.log.error({ code: safeCode(err) }, 'envelope sweep failed');
    });
  }, SWEEP_INTERVAL_MS);
  envelopeSweeper.unref();
  const ephemeralSweeper = setInterval(() => {
    sweepExpiredEphemeralEnvelopes(ctx.pool, ctx.now()).catch((err: unknown) => {
      app.log.error({ code: safeCode(err) }, 'ephemeral envelope sweep failed');
    });
  }, EPHEMERAL_SWEEP_INTERVAL_MS);
  ephemeralSweeper.unref();
  const linkSweeper = setInterval(() => {
    sweepExpiredLinkRequests(ctx.pool, ctx.now()).catch((err: unknown) => {
      app.log.error({ code: safeCode(err) }, 'link sweep failed');
    });
  }, SWEEP_INTERVAL_MS);
  linkSweeper.unref();
  const unlistedSweeper = setInterval(() => {
    sweepUnlistedDevices(ctx.pool, ctx.now(), ctx.config.unlistedDeviceTtlMs)
      .then((removed) => {
        // After the commit; the notifier never throws.
        for (const { accountId, deviceId } of removed) ctx.notifier.close(accountId, deviceId, 'revoked');
      })
      .catch((err: unknown) => {
        app.log.error({ code: safeCode(err) }, 'unlisted device sweep failed');
      });
  }, SWEEP_INTERVAL_MS);
  unlistedSweeper.unref();
  const blobSweeper = setInterval(() => {
    sweepExpiredBlobs(ctx.pool, ctx.blobs, ctx.now(), app.log).catch((err: unknown) => {
      app.log.error({ code: safeCode(err) }, 'blob sweep failed');
    });
  }, SWEEP_INTERVAL_MS);
  blobSweeper.unref();
  app.addHook('onClose', async () => {
    clearInterval(blobSweeper);
    clearInterval(unlistedSweeper);
    clearInterval(sweeper);
    clearInterval(envelopeSweeper);
    clearInterval(ephemeralSweeper);
    clearInterval(linkSweeper);
  });

  await registerSignupRoutes(app);
  await registerAuthRoutes(app);
  await registerDeviceRoutes(app);
  await registerKeyRoutes(app);
  await registerBundleRoutes(app);
  await registerIdentityRoutes(app);
  await registerMessageRoutes(app);
  await registerSealedRoutes(app);
  await registerWsRoutes(app);
  await registerBackupRoutes(app);
  await registerAccountRoutes(app);
  await registerRecoveryRoutes(app);
  await registerLinkRoutes(app);
  await registerBlobRoutes(app);

  return app;
}

export function safeCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SAFE_CODE.test(code) ? code : null;
}
