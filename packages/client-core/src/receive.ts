import {
  CryptoError,
  decryptPreKeyMessage,
  equal,
  fromBase64Url,
  MessageType,
  openSealedSender,
  sessionDecrypt,
  toBase64Url,
  type Bytes,
  type IdentityKeyPair,
  type KeyPair,
  type PreKeyLookup,
  type SealedSenderContent,
  type Session,
} from '@orbit/crypto';
import { decodeContent, normalizeUsername } from '@orbit/protocol';
import { TIMING } from './constants';
import type { Core } from './core';
import { OrbitError } from './errors';
import { storedIdentity } from './prekeys';
import {
  del,
  keys,
  listJson,
  loadSession,
  newContact,
  put,
  putSession,
  readJson,
  requireSignedIn,
  toMessage,
  type AccountRecord,
  type ContactRecord,
  type HeldRecord,
  type MessageRecord,
  type OneTimePreKeyRecord,
  type SeenRecord,
  type SignedPreKeyRecord,
} from './state';
import type { StoreOp } from './types';

export type ReceiveOutcome = 'stored' | 'duplicate' | 'dropped' | 'held';

type DropReason = 'unreadable' | 'unsupported';

/** What one envelope does: the writes (one batch) and the events that follow once they are durable. */
interface Plan {
  outcome: ReceiveOutcome;
  ops: StoreOp[];
  after(core: Core): void;
}

const SEEN_PRUNE_INTERVAL_MS = 3_600_000;
/** Clock time of the last `seen/` scan, per client. */
const lastSeenPrune = new WeakMap<Core, number>();

const nothing = (): void => {};

function drop(reason: DropReason): Plan {
  return { outcome: 'dropped', ops: [], after: (core) => core.events.emit('undecryptable', { reason }) };
}

/**
 * Receives one sealed envelope. Runs inside `core.queue` (callers wrap it). Resolves for every envelope that is now
 * safe to acknowledge; rejects only when the store fails (then nothing was written and the envelope must NOT be
 * acknowledged). Everything an envelope changes is written in one batch; events fire only after it resolved.
 */
export async function processEnvelope(core: Core, envelope: Bytes, opts: { heldKey?: string } = {}): Promise<ReceiveOutcome> {
  const account = await requireSignedIn(core.store);
  const ours = storedIdentity(account.identityPrivateKey);
  const now = core.clock.now();

  const plan = await planEnvelope(core, account, ours, envelope, opts, now);
  const prune = await seenPruneOps(core, now);
  const ops = [...plan.ops, ...prune.ops];
  if (ops.length > 0) await core.store.batch(ops);
  if (prune.scanned) lastSeenPrune.set(core, now);
  plan.after(core);
  return plan.outcome;
}

/** At most one `seen/` scan per hour of clock time; markers older than `seenTtlMs` are deleted. */
async function seenPruneOps(core: Core, now: number): Promise<{ scanned: boolean; ops: StoreOp[] }> {
  const last = lastSeenPrune.get(core);
  if (last !== undefined && now - last < SEEN_PRUNE_INTERVAL_MS) return { scanned: false, ops: [] };
  const seen = await listJson<SeenRecord>(core.store, keys.seenPrefix);
  return { scanned: true, ops: seen.filter((e) => now - e.value.t > TIMING.seenTtlMs).map((e) => del(e.key)) };
}

async function planEnvelope(
  core: Core,
  account: AccountRecord,
  ours: IdentityKeyPair,
  envelope: Bytes,
  opts: { heldKey?: string },
  now: number,
): Promise<Plan> {
  const { store } = core;

  let sealed: SealedSenderContent;
  try {
    sealed = openSealedSender(ours, envelope);
  } catch {
    return drop('unreadable');
  }
  // The claimed name is not authenticated (docs/protocol.md §7); it only selects the session and the pin to check.
  const sender = normalizeUsername(sealed.senderUsername);
  if (sender === null) return drop('unreadable');
  if (sealed.type !== MessageType.Normal && sealed.type !== MessageType.PreKey) return drop('unreadable');
  const deviceId = sealed.senderDeviceId;

  // Store reads happen outside the crypto `try`, so a store failure rejects instead of dropping the envelope.
  const existing = await loadSession(store, sender, deviceId);
  if (sealed.type === MessageType.Normal && existing === undefined) return drop('unreadable');
  const lookup = sealed.type === MessageType.PreKey ? await preKeyLookup(core) : undefined;

  let session: Session;
  let plaintext: Bytes;
  let remoteKey: Bytes;
  let usedOneTimePreKeyId = 0;
  /** The new state continues the stored session (rather than replacing it with one from another base key). */
  let continues: boolean;
  try {
    if (lookup === undefined) {
      if (existing === undefined) return drop('unreadable');
      ({ session, plaintext } = sessionDecrypt(existing, sealed.body));
      remoteKey = existing.remoteIdentityKey;
      continues = true;
    } else {
      const r = decryptPreKeyMessage(ours, lookup, sealed.body, existing);
      ({ session, plaintext } = r);
      remoteKey = r.remoteIdentityKey;
      usedOneTimePreKeyId = r.usedOneTimePreKeyId;
      continues = existing !== undefined && equal(existing.baseKey, session.baseKey);
    }
  } catch (err) {
    // A ratchet replay: the envelope was stored before (a crash after the batch and before the ack).
    if (err instanceof CryptoError && err.code === 'duplicate_message') return { outcome: 'duplicate', ops: [], after: nothing };
    return drop('unreadable');
  }

  // Decrypted but not acceptable: nothing is written, so the ratchet and the one-time prekey stay as they were.
  const content = decodeContent(plaintext);
  if (content === null) return drop('unsupported');

  const remoteKeyText = toBase64Url(remoteKey);
  const own = sender === account.username;
  let conversation: string;
  let contact: ContactRecord;
  if (own) {
    // Another device of this account: it must hold the account identity and name the conversation.
    if (!equal(remoteKey, ours.signing.publicKey)) return drop('unreadable');
    if (content.syncTo === undefined || content.syncTo === account.username) return drop('unsupported');
    conversation = content.syncTo;
    contact = (await readJson<ContactRecord>(store, keys.contact(conversation))) ?? newContact(conversation);
  } else {
    if (content.syncTo !== undefined) return drop('unsupported');
    conversation = sender;
    contact = (await readJson<ContactRecord>(store, keys.contact(sender))) ?? newContact(sender);
    if (contact.identityKey !== null && contact.identityKey !== remoteKeyText) {
      return hold(contact, remoteKeyText, envelope, now);
    }
  }

  const sessionOp = putSession(sender, deviceId, session);
  const seenKey = keys.seen(sender, content.id);
  if ((await store.get(seenKey)) !== undefined) {
    // Shown already; keep the ratchet in step when this envelope advanced the stored session.
    return { outcome: 'duplicate', ops: continues ? [sessionOp] : [], after: nothing };
  }

  // Strictly increasing per conversation, so messages received within one clock tick keep their order.
  const at = Math.max(now, (contact.lastMessage?.at ?? -1) + 1);
  const record: MessageRecord = {
    v: 1,
    id: content.id,
    conversation,
    direction: own ? 'out' : 'in',
    body: content.body,
    at,
    status: own ? 'sent' : 'received',
    reason: null,
  };
  const updated: ContactRecord = { ...contact, lastMessage: { at, id: content.id } };
  // A sync copy never touches the pin of the conversation's contact.
  if (!own && updated.identityKey === null) updated.identityKey = remoteKeyText;
  if (!own && opts.heldKey !== undefined) updated.heldCount = Math.max(0, updated.heldCount - 1);

  const ops: StoreOp[] = [
    sessionOp,
    put(keys.message(conversation, at, content.id), record),
    put(seenKey, { t: now } satisfies SeenRecord),
    put(keys.contact(conversation), updated),
  ];
  if (usedOneTimePreKeyId !== 0) ops.push(del(keys.oneTimePreKey(usedOneTimePreKeyId)));
  if (opts.heldKey !== undefined) ops.push(del(opts.heldKey));
  const message = toMessage(record);
  return { outcome: 'stored', ops, after: (core) => core.events.emit('message', { message }) };
}

/** Keeps the envelope of a contact whose key changed until the user decides; nothing is decrypted into the store. */
function hold(contact: ContactRecord, newKey: string, envelope: Bytes, now: number): Plan {
  // A forger must not grow the store: further envelopes are acknowledged and dropped.
  if (contact.heldCount >= TIMING.maxHeldPerContact) return { outcome: 'dropped', ops: [], after: nothing };
  const transition = contact.state !== 'changed';
  const updated: ContactRecord = {
    ...contact,
    state: 'changed',
    changedKey: newKey,
    heldCount: contact.heldCount + 1,
    nextHeld: contact.nextHeld + 1,
  };
  const username = contact.username;
  return {
    outcome: 'held',
    ops: [
      put(keys.contact(username), updated),
      put(keys.held(username, contact.nextHeld), { envelope: toBase64Url(envelope), at: now } satisfies HeldRecord),
    ],
    after: (core) => {
      if (transition) core.events.emit('identityChanged', { username });
    },
  };
}

/** Every stored signed prekey (current and retired) and one-time prekey, for the synchronous `PreKeyLookup`. */
async function preKeyLookup(core: Core): Promise<PreKeyLookup> {
  const signed = new Map<number, KeyPair>();
  for (const { value: k } of await listJson<SignedPreKeyRecord>(core.store, keys.signedPreKeyPrefix)) {
    signed.set(k.id, storedKeyPair(k));
  }
  const oneTime = new Map<number, KeyPair>();
  for (const { value: k } of await listJson<OneTimePreKeyRecord>(core.store, keys.oneTimePreKeyPrefix)) {
    oneTime.set(k.id, storedKeyPair(k));
  }
  return { signedPreKey: (id) => signed.get(id), oneTimePreKey: (id) => oneTime.get(id) };
}

function storedKeyPair(k: { publicKey: string; privateKey: string }): KeyPair {
  try {
    return { publicKey: fromBase64Url(k.publicKey), privateKey: fromBase64Url(k.privateKey) };
  } catch {
    throw new OrbitError('invalid_state');
  }
}
