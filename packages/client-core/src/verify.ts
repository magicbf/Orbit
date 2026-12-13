import { formatSafetyNumber, fromBase64Url, randomBytes, safetyNumber, safetyQrPayload, toBase64Url } from '@orbit/crypto';
import { backupDirtyOps } from './backup';
import type { Core } from './core';
import { OrbitError } from './errors';
import { storedIdentity } from './prekeys';
import {
  del,
  keys,
  listJson,
  put,
  readJson,
  requireSignedIn,
  type AccountRecord,
  type ContactRecord,
  type MessageRecord,
  type OutboxRecord,
} from './state';
import type { ClientEvents, Store, StoreOp } from './types';

// Safety codes and verification (spec 6.8) and the sync of contact decisions to the own devices (spec 6.6).

const CONTENT_ID_BYTES = 16;
export const IDENTITY_CHANGED = 'identity_changed';

type SentEvent = ClientEvents['sent'];
export type ContactStateValue = 'trusted' | 'blocked' | 'deleted';

/**
 * Adds to `batch` one outbox entry of kind `contact_state`: a decision about `username`, for the key `identityKey`,
 * for the account's other devices (a sync leg only, no message). A decision about a name with no pinned key cannot be
 * stated and is not queued. The entry's `at` is later than every queued `contact_state`, so that the decisions reach
 * the other devices in the order they were made. The caller writes the batch and wakes the outbox.
 */
export async function queueContactState(
  core: Core,
  account: AccountRecord,
  username: string,
  identityKey: string | null,
  state: ContactStateValue,
  verified: boolean,
  batch: StoreOp[],
): Promise<void> {
  if (identityKey === null) return;
  let at = core.clock.now();
  for (const { value } of await listJson<OutboxRecord>(core.store, keys.outboxPrefix)) {
    if (value.kind === 'contact_state' && value.at >= at) at = value.at + 1;
  }
  const id = toBase64Url(randomBytes(CONTENT_ID_BYTES));
  const entry: OutboxRecord = {
    v: 1,
    id,
    at,
    to: account.username,
    kind: 'contact_state',
    contactState: { username, identityKey, state, verified },
    legs: [{ target: account.username, syncTo: account.username, version: 0, envelopes: [], done: false }],
    attempts: 0,
    nextAttemptAt: at,
    reason: null,
    staleStreak: 0,
  };
  batch.push(put(keys.outbox(at, id), entry));
}

/** The pinned key of `username` as bytes, or `invalid_state` when there is no pin. */
async function pinnedOf(core: Core, username: string): Promise<ContactRecord & { identityKey: string }> {
  const contact = await readJson<ContactRecord>(core.store, keys.contact(username));
  if (contact === undefined || contact.identityKey === null) throw new OrbitError('invalid_state');
  return contact as ContactRecord & { identityKey: string };
}

/** Inside the queue. The safety number of this account and `username` for the pinned key (`invalid_state` without a pin). */
export async function safetyCodeOf(
  core: Core,
  username: string,
): Promise<{ digits: string; formatted: string; qr: Uint8Array; identityKey: string }> {
  const account = await requireSignedIn(core.store);
  const contact = await pinnedOf(core, username);
  const own = storedIdentity(account.identityPrivateKey).signing.publicKey;
  const theirs = fromBase64Url(contact.identityKey);
  const digits = safetyNumber(account.username, own, username, theirs);
  return { digits, formatted: formatSafetyNumber(digits), qr: safetyQrPayload(account.username, own, username, theirs), identityKey: contact.identityKey };
}

/**
 * Inside the queue. Marks (or, with `false`, unmarks) the pinned key of a trusted contact as verified, and tells the own
 * devices. With `expectedKey` (the key whose code the user compared) the pin must still be that key, `invalid_state`
 * otherwise, before any write.
 */
export async function setVerified(core: Core, username: string, verified: boolean, expectedKey?: string): Promise<void> {
  const account = await requireSignedIn(core.store);
  const contact = await pinnedOf(core, username);
  if (contact.state !== 'trusted') throw new OrbitError('invalid_state');
  if (expectedKey !== undefined && contact.identityKey !== expectedKey) throw new OrbitError('invalid_state');
  const { verified: _v, verifiedKey: _k, ...rest } = contact;
  const next: ContactRecord = verified ? { ...rest, verified: true, verifiedKey: contact.identityKey } : rest;
  const ops: StoreOp[] = [put(keys.contact(username), next)];
  await queueContactState(core, account, username, contact.identityKey, 'trusted', verified, ops);
  ops.push(...(await backupDirtyOps(core)));
  await core.store.batch(ops);
}

/** Whether the pinned key of `contact` is the one that was verified. */
export function isVerified(contact: ContactRecord): boolean {
  return contact.verified === true && contact.verifiedKey !== undefined && contact.verifiedKey === contact.identityKey;
}

/** Outbox entries to `username` with their messages. */
export async function entriesTo(store: Store, username: string): Promise<{ key: string; entry: OutboxRecord; message: MessageRecord | undefined }[]> {
  const out = [];
  for (const { key, value: entry } of await listJson<OutboxRecord>(store, keys.outboxPrefix)) {
    if (entry.to !== username) continue;
    out.push({ key, entry, message: await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id)) });
  }
  return out;
}

/**
 * The writes that re-pin the new key of a `changed` contact and forget everything tied to the old one (its sessions,
 * the device cache, envelopes stored for it, the verification of the old key), and the events that follow them. The
 * caller adds the backup mark, writes the batch and emits the events.
 */
export async function repinOps(core: Core, contact: ContactRecord & { changedKey: string }, verified: boolean): Promise<{ ops: StoreOp[]; events: SentEvent[] }> {
  const { store } = core;
  const username = contact.username;
  const { verified: _v, verifiedKey: _k, ...rest } = contact;
  const repinned: ContactRecord = {
    ...rest,
    identityKey: contact.changedKey,
    state: 'trusted',
    updatedAt: core.clock.now(),
    changedKey: null,
    listVersion: 0,
    deviceIds: [],
    ...(verified ? { verified: true, verifiedKey: contact.changedKey } : {}),
  };
  const ops: StoreOp[] = [put(keys.contact(username), repinned)];
  for (const { key } of await store.list(keys.sessionPrefix(username))) ops.push(del(key));
  const events: SentEvent[] = [];
  for (const { key, entry, message } of await entriesTo(store, username)) {
    // Envelopes stored for the old key are of no use to the new one: the main leg is encrypted again.
    const legs = entry.legs.map((l) => (l.done || l.syncTo !== undefined || l.target !== username ? l : { ...l, version: 0, envelopes: [] }));
    const reason = entry.reason === IDENTITY_CHANGED ? null : entry.reason;
    const next: OutboxRecord = { ...entry, legs, reason };
    if (JSON.stringify(next) !== JSON.stringify(entry)) ops.push(put(key, next));
    // A queued message no longer waits for the user; a failed one stays failed until `retry`.
    if (message !== undefined && message.status === 'queued' && message.reason === IDENTITY_CHANGED) {
      ops.push(put(keys.message(entry.to, entry.at, entry.id), { ...message, reason: null } satisfies MessageRecord));
      events.push({ id: entry.id, conversation: entry.to, status: 'queued' });
    }
  }
  return { ops, events };
}
