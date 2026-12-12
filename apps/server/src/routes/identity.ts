import type { FastifyInstance } from 'fastify';
import { normalizeUsername, type IdentityResponse } from '@orbit/protocol';
import { requireDevice } from '../app';
import { ApiError } from '../errors';
import { chargeBundleLookup, readSignedList } from './bundles';

export async function registerIdentityRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  // The identity key and signed device list of a name, with no prekeys taken: the check a client
  // makes on a stranger's first message. It costs the caller exactly what a bundle fetch costs.
  app.get<{ Params: { username: string } }>(
    '/v1/identity/:username',
    { onRequest: requireDevice },
    async (req): Promise<IdentityResponse> => {
      chargeBundleLookup(ctx, req.ip, req.device, req.params.username);
      const username = normalizeUsername(req.params.username);
      if (username === null) throw new ApiError('not_found');
      const found = await readSignedList(ctx.pool, username);
      if (found === null) throw new ApiError('not_found');
      return { identityKey: found.identityKey, deviceList: found.deviceList };
    },
  );
}
