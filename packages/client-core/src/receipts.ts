import { randomBytes, toBase64Url } from '@orbit/crypto';
import { normalizeUsername } from '@orbit/protocol';
import type { Core } from './core';
import { OrbitError } from './errors';
import { currentSettings } from './settings';
import { keys, listJson, put, readJson, requireSignedIn, type ContactRecord, type MessageRecord, type OutboxRecord } from './state';
import type { StoreOp } from './types';

// Read receipts (spec 5): a `read` to a trusted contact, and a `read` with `conversation` to the own devices.

const CONTENT_ID_BYTES = 16;
/** A `read` names at most this many ids. */
const MAX_READ_IDS = 100;

function entry(to: string, at: number, read: NonNullable<OutboxRecord['read']>, legs: OutboxRecord['legs']): OutboxRecord {
  return {
    v: 1,
    id: toBase64Url(randomBytes(CONTENT_ID_BYTES)),
    at,
    to,
    kind: 'read',
    read,
    legs,
    attempts: 0,
    nextAttemptAt: at,
    reason: null,
    staleStreak: 0,
  };
}

/**
 * Inside the queue. Covers the incoming messages of `username` after `receiptedUpTo` and up to `upTo`: one receipt to the
 * contact (receipts on, contact trusted; the newest 100 at most), always the own-device sync, and the new mark. The
 * mark moves whether or not a receipt went out, so that switching receipts on later never sends old ones.
 */
export async function markRead(core: Core, username: string, upTo: { id: string; at: number }): Promise<void> {
  const to = normalizeUsername(username);
  if (to === null || typeof upTo?.id !== 'string' || typeof upTo.at !== 'number') throw new OrbitError('invalid_request');
  const account = await requireSignedIn(core.store);
  const contact = await readJson<ContactRecord>(core.store, keys.contact(to));
  if (contact === undefined || to === account.username) return;
  const mark = contact.receiptedUpTo;
  if (mark !== undefined && (upTo.at < mark.at || (upTo.at === mark.at && upTo.id <= mark.id))) return;
  const incoming = (await listJson<MessageRecord>(core.store, keys.messagePrefix(to)))
    .map((e) => e.value)
    .filter((m) => m.direction === 'in');
  const target = incoming.find((m) => m.id === upTo.id && m.at === upTo.at);
  if (target === undefined) return;
  const covered = incoming.filter((m) => (mark === undefined || m.at > mark.at) && m.at <= upTo.at);
  const ops: StoreOp[] = [put(keys.contact(to), { ...contact, receiptedUpTo: { at: upTo.at, id: upTo.id } } satisfies ContactRecord)];
  const at = core.clock.now();
  if (currentSettings(account).readReceipts && contact.state === 'trusted' && contact.identityKey !== null && covered.length > 0) {
    const ids = covered.slice(-MAX_READ_IDS).map((m) => m.id);
    const e = entry(to, at, { ids }, [{ target: to, version: 0, envelopes: [], done: false }]);
    ops.push(put(keys.outbox(at, e.id), e));
  }
  const sync = entry(account.username, at, { ids: [upTo.id], conversation: to, upToAt: upTo.at }, [
    { target: account.username, syncTo: account.username, version: 0, envelopes: [], done: false },
  ]);
  ops.push(put(keys.outbox(at, sync.id), sync));
  await core.store.batch(ops);
}

