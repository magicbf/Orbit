import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { LIMITS, type BlobUploadResponse } from '@orbit/protocol';
import { requireDevice } from '../app';
import { isBlobId } from '../blobs/store';
import { ApiError } from '../errors';
import { ipPrefix } from '../ratelimit';

const MIB = 1024 * 1024;

export async function registerBlobRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;
  // A scope of its own: the raw-bytes parser (and the removal of the JSON one) applies to these routes only.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.post(
      '/v1/blobs',
      {
        bodyLimit: LIMITS.maxBlobBytes,
        onRequest: async (req) => {
          await requireDevice(req);
          const key = req.device.accountId;
          if (ctx.blobUploadLimiter.isLimited(key)) throw new ApiError('rate_limited', ctx.blobUploadLimiter.retryAfterSeconds(key));
          ctx.blobUploadLimiter.add(key);
        },
      },
      async (req): Promise<BlobUploadResponse> => {
        const body = req.body;
        if (!Buffer.isBuffer(body) || body.length === 0 || body.length > LIMITS.maxBlobBytes) throw new ApiError('invalid_request');
        // Bytes are counted in whole MiB (rounded up), so a day's window holds a few hundred entries, not millions.
        const key = req.device.accountId;
        const units = Math.ceil(body.length / MIB);
        const wait = ctx.blobBytesLimiter.retryAfterSecondsFor(key, units);
        if (wait > 0) throw new ApiError('rate_limited', wait);
        ctx.blobBytesLimiter.add(key, units);

        const id = toBase64Url(randomBytes(16));
        await ctx.blobs.put(id, body);
        try {
          await ctx.pool.query('INSERT INTO blobs (id, size, expires_at) VALUES ($1, $2, $3)', [
            id,
            body.length,
            ctx.now() + LIMITS.blobTtlMs,
          ]);
        } catch (err) {
          await ctx.blobs.delete(id).catch(() => {});
          throw err;
        }
        return { id };
      },
    );

    scope.get<{ Params: { id: string } }>(
      '/v1/blobs/:id',
      {
        // No sign-in: the id is the capability, and the bytes are ciphertext.
        onRequest: async (req) => {
          const key = ipPrefix(req.ip);
          if (ctx.blobDownloadLimiter.isLimited(key)) throw new ApiError('rate_limited', ctx.blobDownloadLimiter.retryAfterSeconds(key));
          ctx.blobDownloadLimiter.add(key);
        },
      },
      async (req, reply) => {
        const { id } = req.params;
        if (!isBlobId(id)) throw new ApiError('not_found');
        const { rows } = await ctx.pool.query('SELECT 1 FROM blobs WHERE id = $1 AND expires_at > $2', [id, ctx.now()]);
        if (rows.length === 0) throw new ApiError('not_found');
        const bytes = await ctx.blobs.get(id);
        if (bytes === null) throw new ApiError('not_found');
        return reply.header('content-type', 'application/octet-stream').header('cache-control', 'no-store').send(Buffer.from(bytes));
      },
    );
  });
}
