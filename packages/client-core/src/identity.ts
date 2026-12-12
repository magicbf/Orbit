import { fromBase64Url, type Bytes } from '@orbit/crypto';
import { normalizeUsername } from '@orbit/protocol';
import { backupDirtyOps } from './backup';
import type { Core } from './core';
import { OrbitError } from './errors';
import { processEnvelope } from './receive';
import { verifyBundle, type BundleVerdict } from './recipients';
import {
  del,
  keys,
  listJson,
  put,
  readJson,
  requireSignedIn,
  type ContactRecord,
  type HeldRecord,
  type MessageRecord,
  type OutboxRecord,
} from './state';
import type { ClientEvents, IdentityStatus, Store, StoreOp } from './types';

// Identity pinning decisions (spec §4.8). Detection lives where the keys are seen: the send path (a bundle under
// another key, `verifyPinnedBundle`) and the receive path (`hold` in receive.ts).

const IDENTITY_CHANGED = 'identity_changed';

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
  if (contact === undefined || contact.identityKey === null) return { state: 'unpinned', held: 0 };
  const status: IdentityStatus = { state: contact.state === 'changed' ? 'changed' : 'trusted', identityKey: contact.identityKey, held: contact.heldCount };
  if (contact.state === 'changed' && contact.changedKey !== null) status.newIdentityKey = contact.changedKey;
  return status;
}

type SentEvent = ClientEvents['sent'];

/** Outbox entries to `username` with their messages. */
async function entriesTo(store: Store, username: string): Promise<{ key: string; entry: OutboxRecord; message: MessageRecord | undefined }[]> {
  const out = [];
  for (const { key, value: entry } of await listJson<OutboxRecord>(store, keys.outboxPrefix)) {
    if (entry.to !== username) continue;
    out.push({ key, entry, message: await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id)) });
  }
  return out;
}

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
    const ops: StoreOp[] = [
      put(keys.contact(username), {
        ...contact,
        identityKey: contact.changedKey,
        state: 'trusted',
        updatedAt: core.clock.now(),
        changedKey: null,
        listVersion: 0,
        deviceIds: [],
      } satisfies ContactRecord),
      ...(await backupDirtyOps(core)),
    ];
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

/** Each held envelope of `username` through the receive path, oldest first; each outcome removes its record. */
async function replayHeld(core: Core, username: string): Promise<void> {
  for (const { key, value } of await listJson<HeldRecord>(core.store, keys.heldPrefix(username))) {
    let envelope: Bytes;
    try {
      envelope = fromBase64Url(value.envelope);
    } catch {
      // A damaged record is dropped like an unreadable envelope.
      envelope = new Uint8Array(0);
    }
    await processEnvelope(core, envelope, { heldKey: key });
  }
}
