import { fromBase64Url, normalizeLinkCode, sealLinkBundle, verifyLinkRequestMac } from '@orbit/crypto';
import { LIMITS } from '@orbit/protocol';
import { readOwnList, republish } from './account';
import type { Core } from './core';
import { OrbitError } from './errors';
import { backupContactOf } from './backup';
import { encodePayload } from './link';
import { storedIdentity } from './prekeys';
import { del, keys, listJson, put, readJson, requireSignedIn, type ContactRecord } from './state';
import type { DeviceListing, StoreOp } from './types';

const MAX_DEVICE_ID = 0xffffffff;

function isDeviceId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_DEVICE_ID;
}

/** 1 to `LIMITS.maxDevices` distinct device ids; anything else is `invalid_request`. */
function checkIds(ids: unknown): asserts ids is number[] {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > LIMITS.maxDevices) throw new OrbitError('invalid_request');
  if (!ids.every(isDeviceId) || new Set(ids).size !== ids.length) throw new OrbitError('invalid_request');
}

/** The account's devices and its list, verified with the own identity key (`bad_response` when it does not verify). */
export async function listDevices(core: Core): Promise<DeviceListing> {
  const account = await requireSignedIn(core.store);
  const identity = storedIdentity(account.identityPrivateKey);
  const res = await core.api.devices();
  const list = await readOwnList(core, account, identity, res);
  return {
    devices: res.devices
      .map((d) => ({ id: d.id, createdAt: d.createdAt, self: d.id === account.deviceId }))
      .sort((x, y) => x.id - y.id),
    list: res.deviceList === null ? null : { version: list.version, deviceIds: list.ids },
  };
}

/**
 * Inside the queue: publishes `ids` as the own list at the server's version plus one (stale retries included). Every
 * id must be a device of this account (`unknown_device`, checked against the server's rows, and again by the server).
 */
export async function publishList(core: Core, ids: unknown): Promise<void> {
  checkIds(ids);
  const account = await requireSignedIn(core.store);
  const published = await republish(core, account.username, storedIdentity(account.identityPrivateKey), (_listed, rows) => {
    if (ids.some((id) => !rows.includes(id))) throw new OrbitError('unknown_device');
    return ids;
  });
  if (published !== null) await forgetDevices(core, account.username, account.deviceId, published, null);
}

/**
 * Inside the queue: removes another device of this account. The list without it goes first (a list naming a removed
 * device makes every sender meet a 409), then the device row is deleted (which revokes its token: its socket closes
 * with 4001 and it signs out), then the local sessions with it and the cached own device set forget it. Idempotent: an
 * id that is neither listed nor a device is taken as already removed (the server's DELETE of a missing row is a 204),
 * so a retry after a lost reply resolves and finishes the cleanup. Any failure leaves the local state untouched.
 */
export async function removeDevice(core: Core, deviceId: unknown): Promise<void> {
  if (!isDeviceId(deviceId)) throw new OrbitError('invalid_request');
  const account = await requireSignedIn(core.store);
  const own = account.deviceId;
  if (deviceId === own) throw new OrbitError('invalid_request');
  const published = await republish(core, account.username, storedIdentity(account.identityPrivateKey), (listed, rows) => {
    // Already unlisted (an earlier remove, or a device never listed): only the DELETE and the cleanup remain.
    if (!listed.includes(deviceId)) return null;
    const ids = listed.filter((id) => id !== deviceId);
    // A list is never empty; this device is always one of the account's devices.
    return ids.length > 0 ? ids : [own];
  });
  // A failed DELETE leaves the device signed in and syncing to us: the local state stays as it was, for a retry.
  await core.api.deleteDevice(deviceId);
  await forgetDevices(core, account.username, own, published, deviceId);
}

/**
 * Brings the own-username contact cache (which holds the other devices, never this one) in line with a published
 * list: devices no longer listed leave the deliverable set; the cached version moves to the new one only when the
 * cache was current and the list adds no device (then the new deliverable set is known exactly; otherwise the next
 * sync copy recovers through a 409). `removed` also loses its sessions.
 */
async function forgetDevices(
  core: Core,
  username: string,
  own: number,
  published: { previous: number; version: number; ids: number[] } | null,
  removed: number | null,
): Promise<void> {
  const { store } = core;
  const ops: StoreOp[] = [];
  if (removed !== null && (await store.get(keys.session(username, removed))) !== undefined) {
    ops.push(del(keys.session(username, removed)));
  }
  const contact = await readJson<ContactRecord>(store, keys.contact(username));
  if (contact !== undefined) {
    const keep = (id: number): boolean => id !== removed && (published === null || published.ids.includes(id));
    const deviceIds = contact.deviceIds.filter(keep);
    const current =
      published !== null &&
      contact.listVersion === published.previous &&
      published.ids.every((id) => id === own || contact.deviceIds.includes(id));
    const next: ContactRecord = { ...contact, deviceIds, listVersion: current ? published.version : contact.listVersion };
    if (JSON.stringify(next) !== JSON.stringify(contact)) ops.push(put(keys.contact(username), next));
  }
  if (ops.length > 0) await store.batch(ops);
}

/**
 * Inside the queue: the approver side of linking. The code the new browser shows picks the one open request whose mac
 * verifies under it, this account's name, the request's device id and public key; none, or more than one, is
 * `link_not_found` (never a guess). Posts the identity, backup key, own-list mark and trusted pins sealed for that
 * key. The code is never stored or put in an error. Publishes no list: the new device does that itself.
 */
export async function approveLink(core: Core, code: unknown): Promise<{ deviceId: number }> {
  const account = await requireSignedIn(core.store);
  if (account.setup !== 'complete') throw new OrbitError('invalid_state');
  let normalized: string;
  try {
    normalized = normalizeLinkCode(typeof code === 'string' ? code : '');
  } catch {
    throw new OrbitError('link_not_found');
  }
  const { requests } = await core.api.linkRequests();
  const matches = requests.filter((r) => {
    try {
      return verifyLinkRequestMac(normalized, account.username, r.deviceId, fromBase64Url(r.publicKey), fromBase64Url(r.mac));
    } catch {
      return false;
    }
  });
  const [match, ...more] = matches;
  if (match === undefined || more.length > 0) throw new OrbitError('link_not_found');

  const contacts = (await listJson<ContactRecord>(core.store, keys.contactPrefix))
    .map((e) => e.value)
    .filter((c) => c.username !== account.username)
    .flatMap((c) => backupContactOf(c) ?? []);
  const plaintext = encodePayload({
    username: account.username,
    identityPrivateKey: account.identityPrivateKey,
    // A key this device knows to be outdated is not handed on.
    backupKey: account.backupKeyOutdated === true ? null : (account.backupKey ?? null),
    ownListVersion: account.ownListVersion ?? 0,
    backupVersion: account.backupVersion,
    contacts,
    // The registered key only: the new device never replaces the account's single delivery token.
    ...(account.profileKey !== undefined && account.deliveryTokenRegistered === true && account.rotationPending !== true
      ? { profileKey: account.profileKey }
      : {}),
    ...(account.settings === undefined ? {} : { settings: account.settings }),
  });
  await core.api.putLinkBundle(match.deviceId, sealLinkBundle(fromBase64Url(match.publicKey), normalized, plaintext));
  return { deviceId: match.deviceId };
}
