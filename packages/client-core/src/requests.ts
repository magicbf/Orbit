import { fromBase64Url, equal, verifyDeviceList, type Bytes } from '@orbit/crypto';
import { backupChanges, backupDirtyOps, withBackupDirty } from './backup';
import type { Core } from './core';
import { OrbitError } from './errors';
import { photoWipeOps, releaseRequestPhotos } from './photos';
import { canShareProfileKey, finishRotation, queueProfileKey, startRotation } from './profile';
import { del, keys, listJson, put, readJson, requireSignedIn, toMessage, type ContactRecord, type MessageRecord } from './state';
import type { Message, StoreOp } from './types';
import { queueContactState } from './verify';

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

// ---- decisions on requests (spec 6.7) -------------------------------------------------------------

/**
 * The record of an accepted request: trusted, with no request count (the messages stay, now a conversation). The
 * request's messages count as already covered, so that no read receipt is ever sent for them (spec 5.2).
 */
export function acceptedRecord(contact: ContactRecord, now: number): ContactRecord {
  const { requestCount: _count, ...rest } = contact;
  const mark = contact.receiptedUpTo;
  const newest = contact.lastMessage;
  const covered = newest !== null && newest !== undefined && (mark === undefined || newest.at > mark.at) ? { receiptedUpTo: { at: newest.at, id: newest.id } } : {};
  return { ...rest, ...covered, state: 'trusted', updatedAt: now };
}

/** Open requests with at least one message (a request that holds only a profile key is not shown), newest first. */
export async function listRequests(core: Core): Promise<{ username: string; count: number; last: Message | null }[]> {
  const requests = (await listJson<ContactRecord>(core.store, keys.contactPrefix))
    .map((e) => e.value)
    .filter((c) => c.state === 'request' && (c.requestCount ?? 0) >= 1);
  requests.sort((a, b) => (b.lastMessage?.at ?? 0) - (a.lastMessage?.at ?? 0) || (a.username < b.username ? -1 : 1));
  const out = [];
  for (const c of requests) {
    const record = c.lastMessage === null ? undefined : await readJson<MessageRecord>(core.store, keys.message(c.username, c.lastMessage.at, c.lastMessage.id));
    out.push({ username: c.username, count: c.requestCount as number, last: record === undefined ? null : toMessage(record) });
  }
  return out;
}

async function requestOf(core: Core, username: string): Promise<ContactRecord> {
  const contact = await readJson<ContactRecord>(core.store, keys.contact(username));
  if (contact === undefined || contact.state !== 'request') throw new OrbitError('invalid_state');
  return contact;
}

/** Inside the queue. `request` becomes `trusted`; our profile key is queued to them. The caller wakes the outbox. */
export async function acceptRequest(core: Core, username: string): Promise<void> {
  const account = await requireSignedIn(core.store);
  const contact = await requestOf(core, username);
  const now = core.clock.now();
  // Our key goes to them once its token is registered (held back until then, see `ensureProfileKey`).
  const share = canShareProfileKey(account);
  const ops: StoreOp[] = [put(keys.contact(username), { ...acceptedRecord(contact, now), ...(share ? { profileKeySent: true } : {}) } satisfies ContactRecord)];
  if (share) queueProfileKey(core, username, ops, now);
  await queueContactState(core, account, username, contact.identityKey, 'trusted', false, ops);
  ops.push(...(await backupDirtyOps(core)));
  // The photos that waited for this decision are fetched now.
  const released = await releaseRequestPhotos(core, username);
  ops.push(...released.ops);
  await core.store.batch(ops);
  core.events.emit('requestChanged', { username });
  released.started();
}

/**
 * What of a conversation partner goes besides its contact record: messages, held envelopes, seen markers and, with
 * `sessions`, the sessions. A deleted request keeps its sessions, so that the sender's next message still decrypts and
 * is checked as a new request; a block drops them.
 */
export async function wipeOps(core: Core, username: string, sessions: boolean): Promise<StoreOp[]> {
  const ops: StoreOp[] = [];
  const prefixes = [keys.messagePrefix(username), keys.heldPrefix(username), `${keys.seenPrefix}${username}/`];
  if (sessions) prefixes.push(keys.sessionPrefix(username));
  for (const prefix of prefixes) {
    for (const { key } of await core.store.list(prefix)) ops.push(del(key));
  }
  // A photo message keeps its JPEG under its own key.
  ops.push(...(await photoWipeOps(core, username)));
  return ops;
}

/** Inside the queue. One batch deletes the request, its messages, held envelopes and seen markers (its sessions stay); a later message is a new request. */
export async function deleteRequest(core: Core, username: string): Promise<void> {
  const account = await requireSignedIn(core.store);
  const contact = await requestOf(core, username);
  const ops: StoreOp[] = [del(keys.contact(username)), ...(await wipeOps(core, username, false))];
  await queueContactState(core, account, username, contact.identityKey, 'deleted', false, ops);
  await core.store.batch(ops);
  core.events.emit('requestChanged', { username });
}

/**
 * Inside the queue. Keeps only the pin of `username` (state `blocked`); deletes its sessions, messages, held
 * envelopes, the outbox entries addressed to it, its profile key and the verification; then rotates our profile key.
 * Works on a request, a trusted or a changed contact, and on a name with no record. Blocking a blocked name does
 * nothing. The caller wakes the outbox (the rotation queues sends).
 */
export async function blockContact(core: Core, username: string): Promise<void> {
  const account = await requireSignedIn(core.store);
  if (username === account.username) throw new OrbitError('invalid_request');
  const contact = await readJson<ContactRecord>(core.store, keys.contact(username));
  if (contact?.state === 'blocked') return;
  const ops = await wipeOps(core, username, true);
  for (const { key, value } of await listJson<{ to: string }>(core.store, keys.outboxPrefix)) {
    if (value.to === username) ops.push(del(key));
  }
  const blocked: ContactRecord = {
    v: 1,
    username,
    identityKey: contact?.identityKey ?? null,
    state: 'blocked',
    changedKey: null,
    listVersion: 0,
    deviceIds: [],
    heldCount: 0,
    nextHeld: 0,
    lastMessage: null,
    updatedAt: core.clock.now(),
  };
  ops.push(put(keys.contact(username), blocked));
  await queueContactState(core, account, username, blocked.identityKey, 'blocked', false, ops);
  // A request was never backed up; a trusted or changed contact leaves the backup. The one account write also starts
  // the rotation, in the same batch as the block.
  // A blocked contact is in the backup with its pin, a request is not (until now): whatever changes there is pending.
  const next = backupChanges(contact, blocked) ? withBackupDirty(core, account) : account;
  ops.push(put(keys.account, startRotation(next)));
  await core.store.batch(ops);
  if (contact?.state === 'request') core.events.emit('requestChanged', { username });
  await finishRotation(core);
}

/** Inside the queue. Deletes the record of a blocked name; anything else is `invalid_state`. */
export async function unblockContact(core: Core, username: string): Promise<void> {
  const account = await requireSignedIn(core.store);
  const contact = await readJson<ContactRecord>(core.store, keys.contact(username));
  if (contact === undefined || contact.state !== 'blocked') throw new OrbitError('invalid_state');
  const ops: StoreOp[] = [del(keys.contact(username))];
  await queueContactState(core, account, username, contact.identityKey, 'deleted', false, ops);
  // A blocked name with a pin was in the backup.
  if (backupChanges(contact, undefined)) ops.push(...(await backupDirtyOps(core)));
  await core.store.batch(ops);
}

export async function blockedNames(core: Core): Promise<string[]> {
  return (await listJson<ContactRecord>(core.store, keys.contactPrefix)).filter((e) => e.value.state === 'blocked').map((e) => e.value.username);
}
