import type { FastifyInstance } from 'fastify';
import { normalizeUsername, type BundleDeviceWire, type BundleResponse } from '@orbit/protocol';
import { requireDevice } from '../app';
import type { AppContext } from '../context';
import { withTx, type Pool } from '../db';
import { ApiError } from '../errors';
import { admitDistinct, ipPrefix, pairKey } from '../ratelimit';
import { b64out } from '../wire';
import { nameKey } from './auth';

/**
 * Takes the oldest one-time prekey of a device that no other transaction holds, in one
 * statement. `FOR UPDATE SKIP LOCKED` makes concurrent fetches pass over a row that another
 * fetch is deleting instead of waiting for it or reading it too, so each key goes to exactly one
 * bundle; a device with nothing left yields no row.
 */
const TAKE_ONE_TIME_PREKEY = `
  DELETE FROM one_time_prekeys
   WHERE ctid = (SELECT ctid FROM one_time_prekeys
                  WHERE account_id = $1 AND device_id = $2
                  ORDER BY id
                  LIMIT 1
                  FOR UPDATE SKIP LOCKED)
  RETURNING id, public_key`;

/** The asking device of an authenticated bundle request. */
export interface BundleCaller {
  accountId: string;
  deviceId: number;
}

/**
 * The bundle both bundle routes answer with: the account's identity key, signed device list and,
 * per listed device, its signed prekey and one one-time prekey taken from the pool. `username` is
 * already normalized; `caller` is the asking device (excluded when asking for oneself) or `null`
 * for a sealed request. Throws `ApiError('not_found')` for a name nobody holds.
 */
export async function fetchBundle(ctx: AppContext, caller: BundleCaller | null, username: string): Promise<BundleResponse> {
  // Read-only on account and device rows apart from taking prekeys, so no account lock. The
  // account and device queries are separate READ COMMITTED statements, yet the answer is
  // consistent: only devices named by the signed list that was read are returned.
  return withTx(ctx.pool, async (tx) => {
    const account = await readSignedList(tx, username);
    if (account === null) throw new ApiError('not_found');

    // Only devices on the signed list, with a signed prekey, and not the caller's own.
    const own = caller !== null && account.id === caller.accountId ? caller.deviceId : null;
    const devices = await tx.query(
      `SELECT id, signed_prekey_id, signed_prekey, signed_prekey_signature
         FROM devices
        WHERE account_id = $1 AND id = ANY($2::int[]) AND signed_prekey IS NOT NULL
          AND id IS DISTINCT FROM $3::int
        ORDER BY id`,
      [account.id, account.deviceIds, own],
    );

    const out: BundleDeviceWire[] = [];
    for (const d of devices.rows) {
      const taken = await tx.query(TAKE_ONE_TIME_PREKEY, [account.id, d.id]);
      const otp = taken.rows[0];
      const wire: BundleDeviceWire = {
        deviceId: d.id,
        signedPreKey: {
          id: d.signed_prekey_id,
          publicKey: b64out(new Uint8Array(d.signed_prekey)),
          signature: b64out(new Uint8Array(d.signed_prekey_signature)),
        },
      };
      if (otp !== undefined) wire.oneTimePreKey = { id: otp.id, publicKey: b64out(new Uint8Array(otp.public_key)) };
      out.push(wire);
    }

    return { identityKey: account.identityKey, deviceList: account.deviceList, devices: out };
  });
}

/**
 * Charges one bundle-type lookup of `raw` (any spelling) to the caller: per account, per distinct
 * target and per IP. The limiters see every request, whatever the name: an invalid, unknown,
 * pending or retired name costs the caller exactly what a real one does. A request that is turned
 * away records nothing more, and an already seen name is not a new target. Shared by the bundle
 * and identity routes. Throws `ApiError('rate_limited')`.
 */
export function chargeBundleLookup(ctx: AppContext, ip: string, caller: BundleCaller, raw: string): void {
  const ipKey = ipPrefix(ip);
  if (ctx.bundleAccountLimiter.isLimited(caller.accountId)) {
    throw new ApiError('rate_limited', ctx.bundleAccountLimiter.retryAfterSeconds(caller.accountId));
  }
  if (ctx.bundleIpLimiter.isLimited(ipKey)) {
    throw new ApiError('rate_limited', ctx.bundleIpLimiter.retryAfterSeconds(ipKey));
  }
  // Account ids and IP prefixes are fixed-size keys; the name is digested by `pairKey`.
  const wait = admitDistinct(ctx.bundlePairs, ctx.bundleTargets, caller.accountId, pairKey(caller.accountId, nameKey(raw)));
  if (wait > 0) throw new ApiError('rate_limited', wait);
  ctx.bundleAccountLimiter.add(caller.accountId);
  ctx.bundleIpLimiter.add(ipKey);
}

/** The account's identity key and signed device list, or `null` for a name nobody holds. */
export async function readSignedList(
  q: Pick<Pool, 'query'>,
  username: string,
): Promise<{ id: string; identityKey: string; deviceList: BundleResponse['deviceList']; deviceIds: number[] } | null> {
  const acct = await q.query(
    `SELECT id, identity_key, device_list_version, device_list_ids, device_list_signature
       FROM accounts WHERE username = $1 AND state = 'active'`,
    [username],
  );
  const account = acct.rows[0];
  if (account === undefined || account.device_list_signature === null) return null;
  return {
    id: account.id as string,
    identityKey: b64out(new Uint8Array(account.identity_key)),
    deviceIds: account.device_list_ids,
    deviceList: {
      username,
      version: account.device_list_version,
      deviceIds: account.device_list_ids,
      signature: b64out(new Uint8Array(account.device_list_signature)),
    },
  };
}

export async function registerBundleRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;

  app.get<{ Params: { username: string } }>(
    '/v1/bundles/:username',
    { onRequest: requireDevice },
    async (req): Promise<BundleResponse> => {
      const caller = req.device;
      const raw = req.params.username;

      chargeBundleLookup(ctx, req.ip, caller, raw);

      // An invalid name is never sent to the database (it cannot match, and a NUL character
      // would be an error there); it gets the same 404 as a name nobody holds.
      const username = normalizeUsername(raw);
      if (username === null) throw new ApiError('not_found');

      return fetchBundle(ctx, caller, username);
    },
  );
}
