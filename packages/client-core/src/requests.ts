import { fromBase64Url, equal, verifyDeviceList, type Bytes } from '@orbit/crypto';
import type { Core } from './core';
import { OrbitError } from './errors';

/**
 * The verdict of the request check on a stranger's first decryptable envelope (spec §6.6): `ok` (the server's signed
 * record of the claimed name lists the device and holds the key that decrypted), `forged` (it does not, or the name
 * is unknown: acknowledge and drop), `retry` (the check could not be made: keep the envelope unacknowledged).
 */
export type StrangerVerdict =
  | { verdict: 'ok'; listVersion: number; deviceIds: number[] }
  | { verdict: 'forged' }
  | { verdict: 'retry' };

/** `GET /v1/identity/:claimed`, then: the list verifies under the key it came with (minimum version 0), names the device, and the key is the one that decrypted. */
export async function lookupStranger(core: Core, claimed: string, deviceId: number, remoteIdentityKey: Bytes): Promise<StrangerVerdict> {
  let res;
  try {
    res = await core.api.identity(claimed);
  } catch (e) {
    // Only the server's "no such name" condemns the envelope. Anything else (network, 429, 5xx, a proxy's error page,
    // a malformed reply) says nothing about the sender: the envelope stays unacknowledged and is checked again later.
    if (e instanceof OrbitError && e.code === 'not_found') return { verdict: 'forged' };
    return { verdict: 'retry' };
  }
  try {
    const key = fromBase64Url(res.identityKey);
    if (!equal(key, remoteIdentityKey)) return { verdict: 'forged' };
    const wire = res.deviceList;
    const list = verifyDeviceList(
      key,
      { list: { username: wire.username, version: wire.version, deviceIds: wire.deviceIds }, signature: fromBase64Url(wire.signature) },
      0,
    );
    if (list.username !== claimed || !list.deviceIds.includes(deviceId)) return { verdict: 'forged' };
    return { verdict: 'ok', listVersion: list.version, deviceIds: [...list.deviceIds] };
  } catch {
    return { verdict: 'forged' };
  }
}

export async function checkStranger(core: Core, claimed: string, deviceId: number, remoteIdentityKey: Bytes): Promise<'ok' | 'forged' | 'retry'> {
  return (await lookupStranger(core, claimed, deviceId, remoteIdentityKey)).verdict;
}
