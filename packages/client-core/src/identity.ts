import type { Bytes } from '@orbit/crypto';
import { normalizeUsername } from '@orbit/protocol';
import { backupDirtyOps } from './backup';
import type { Core } from './core';
import { OrbitError } from './errors';
import { canShareProfileKey, queueProfileKey } from './profile';
import { replayHeld } from './receive';
import { verifyBundle, type BundleVerdict } from './recipients';
import {
  del,
  keys,
  listJson,
  put,
  readJson,
  requireSignedIn,
  type ContactRecord,
  type MessageRecord,
  type OutboxRecord,
} from './state';
import type { ClientEvents, IdentityStatus, Store, StoreOp } from './types';
import { entriesTo, IDENTITY_CHANGED, isVerified, queueContactState, repinOps } from './verify';

// Identity pinning decisions (spec §4.8). Detection lives where the keys are seen: the send path (a bundle under
// another key, `verifyPinnedBundle`) and the receive path (`hold` in receive.ts).

/** The normalised username, or `invalid_request`. */
export function identityName(username: unknown): string {
  const u = normalizeUsername(username);
  if (u === null) throw new OrbitError('invalid_request');
  return u;
}

/**
 * `verifyBundle` against the pin. The account's own identity never changes under this device, so for `own` a bundle
 * under another key is a bad answer (`bad_response`), never a `changed` verdict.
 */
export function verifyPinnedBundle(username: string, pinned: Bytes | undefined, cachedListVersion: number, wire: unknown, own: boolean): BundleVerdict {
  const verdict = verifyBundle(username, pinned, cachedListVersion, wire);
  if (own && verdict.kind === 'changed') throw new OrbitError('bad_response');
  return verdict;
}

/** The pin of `username` (normalised); a contact without a key (or none at all) is `unpinned`. A local read. */
export async function identityStatus(store: Store, username: string): Promise<IdentityStatus> {
  const contact = await readJson<ContactRecord>(store, keys.contact(username));
  if (contact === undefined) return { state: 'unpinned', held: 0, verified: false, wasVerified: false };
  if (contact.state === 'blocked' || contact.state === 'request') {
    // Neither can be verified; a blocked name may have been blocked before it had a pin.
    return { state: contact.state, ...(contact.identityKey === null ? {} : { identityKey: contact.identityKey }), held: 0, verified: false, wasVerified: false };
  }
  if (contact.identityKey === null) return { state: 'unpinned', held: 0, verified: false, wasVerified: false };
  const changed = contact.state === 'changed';
  const status: IdentityStatus = {
    state: changed ? 'changed' : 'trusted',
    identityKey: contact.identityKey,
    held: contact.heldCount,
    verified: !changed && isVerified(contact),
    wasVerified: changed && isVerified(contact),
  };
  if (contact.state === 'changed' && contact.changedKey !== null) status.newIdentityKey = contact.changedKey;
  return status;
}

type SentEvent = ClientEvents['sent'];

/** The options of `identity.accept`; anything but `undefined` or `{ expectedKey?: string }` is `invalid_request`. */
export function acceptOptions(o: unknown): { expectedKey?: string } {
  if (o === undefined) return {};
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new OrbitError('invalid_request');
  const expectedKey = (o as { expectedKey?: unknown }).expectedKey;
  if (expectedKey === undefined) return {};
  if (typeof expectedKey !== 'string') throw new OrbitError('invalid_request');
  return { expectedKey };
}

/**
 * Inside `core.queue`. Re-pins the new key of a `changed` contact and forgets everything tied to the old one (its
 * sessions, the device cache, envelopes stored for it) in one batch, then replays the held envelopes in order through
 * the normal receive path (each in its own batch). The caller wakes the outbox. A contact that is `trusted` but still
 * holds held records (an accept interrupted before its replay finished) only resumes the replay. Anything else is
 * `invalid_state`. With `expectedKey` (the `newIdentityKey` the user saw), the key that would be pinned must be that
 * one (the contact's pinned key when only the replay is resumed), `invalid_state` otherwise, before any write.
 */
export async function acceptIdentity(core: Core, username: string, expectedKey?: string): Promise<void> {
  const { store } = core;
  await requireSignedIn(store);
  const contact = await readJson<ContactRecord>(store, keys.contact(username));
  if (contact === undefined) throw new OrbitError('invalid_state');
  if (expectedKey !== undefined) {
    const pinning = contact.state === 'changed' ? contact.changedKey : contact.identityKey;
    if (pinning !== expectedKey) throw new OrbitError('invalid_state');
  }
  if (contact.state === 'changed' && contact.changedKey !== null) {
    const account = await requireSignedIn(store);
    const { ops, events } = await repinOps(core, contact as ContactRecord & { changedKey: string }, false);
    ops.push(...(await backupDirtyOps(core)));
    // The own devices re-pin the same key and forget the verification of the old one.
    await queueContactState(core, account, username, contact.changedKey, 'trusted', false, ops);
    // The contact's profile key was ours to share and they may hold an older one: the new key follows the re-pin.
    if (contact.profileKeySent === true && canShareProfileKey(account)) queueProfileKey(core, username, ops);
    await store.batch(ops);
    for (const e of events) core.events.emit('sent', e);
  } else if ((await store.list(keys.heldPrefix(username))).length === 0) {
    throw new OrbitError('invalid_state');
  }
  await replayHeld(core, username);
}

/**
 * Inside `core.queue`. Deletes the held envelopes of a `changed` contact and fails its queued messages (reason
 * `identity_changed`; their outbox entries stay, for `retry` after an accept), in one batch. The contact stays
 * `changed`. Anything but a `changed` contact is `invalid_state`.
 */
export async function rejectIdentity(core: Core, username: string): Promise<void> {
  const { store } = core;
  await requireSignedIn(store);
  const contact = await readJson<ContactRecord>(store, keys.contact(username));
  if (contact === undefined || contact.state !== 'changed') throw new OrbitError('invalid_state');
  const ops: StoreOp[] = [put(keys.contact(username), { ...contact, heldCount: 0 } satisfies ContactRecord)];
  for (const { key } of await store.list(keys.heldPrefix(username))) ops.push(del(key));
  const events: SentEvent[] = [];
  for (const { key, entry, message } of await entriesTo(store, username)) {
    if (message === undefined || message.status !== 'queued') continue;
    ops.push(put(key, { ...entry, reason: IDENTITY_CHANGED } satisfies OutboxRecord));
    ops.push(put(keys.message(entry.to, entry.at, entry.id), { ...message, status: 'failed', reason: IDENTITY_CHANGED } satisfies MessageRecord));
    events.push({ id: entry.id, conversation: entry.to, status: 'failed', reason: IDENTITY_CHANGED });
  }
  await store.batch(ops);
  for (const e of events) core.events.emit('sent', e);
}

/**
 * Inside `core.queue`, at start: finishes the replay of every accepted contact that still has held envelopes (the app
 * stopped or the store failed between the accept batch and the end of its replay).
 */
export async function resumeAccepted(core: Core): Promise<void> {
  for (const { value: contact } of await listJson<ContactRecord>(core.store, keys.contactPrefix)) {
    if (contact.state === 'trusted' && contact.heldCount > 0) await replayHeld(core, contact.username);
  }
}
