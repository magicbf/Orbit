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
import { verifiedList } from './account';
import { backupChanges, backupDirtyOps, withBackupDirty } from './backup';
import { TIMING } from './constants';
import type { Core } from './core';
import { OrbitError } from './errors';
import { nextMessageAt } from './history';
import { photoWipeOps, releaseRequestPhotos } from './photos';
import { storedIdentity } from './prekeys';
import { acceptedRecord, lookupStranger, wipeOps, type StrangerVerdict } from './requests';
import {
  del,
  keys,
  listJson,
  loadSessions,
  MAX_PREVIOUS_SESSIONS,
  newContact,
  put,
  putSessions,
  readJson,
  requireSignedIn,
  toMessage,
  type AccountRecord,
  type ContactRecord,
  type DeviceSessions,
  type HeldRecord,
  type MessageRecord,
  type OneTimePreKeyRecord,
  type SeenRecord,
  type SignedPreKeyRecord,
} from './state';
import type { StoreOp } from './types';
import { currentSettings } from './settings';
import { repinOps } from './verify';

/** `retry`: the request check could not be made; nothing was written and the envelope must NOT be acknowledged. */
export type ReceiveOutcome = 'stored' | 'duplicate' | 'dropped' | 'held' | 'retry';

type DropReason = 'unreadable' | 'unsupported';

/** What one envelope does: the writes (one batch) and the events that follow once they are durable. */
interface Plan {
  outcome: ReceiveOutcome;
  ops: StoreOp[];
  /** Contact records to write (kept apart from `ops` so a held-record cleanup can adjust them). */
  contacts: ContactRecord[];
  after(core: Core): void;
  /** The key of an existing held record that already holds this envelope (it stays). */
  keepsHeld?: string;
  /** With outcome `retry`: the claimed name whose check failed. */
  unchecked?: string;
  /** The contact whose held envelopes go through the receive path once this plan is written (a synced accept). */
  replayFor?: string;
}

const SEEN_PRUNE_INTERVAL_MS = 3_600_000;
/** Clock time of the last `seen/` scan, per client. */
const lastSeenPrune = new WeakMap<Core, number>();

/** docs/protocol.md §4.5: the base key (EK_A) of a type-2 body is bytes 33..65. */
const PREKEY_BASE_KEY_START = 33;
const PREKEY_BASE_KEY_END = 65;

const nothing = (): void => {};

function drop(reason: DropReason): Plan {
  return { outcome: 'dropped', ops: [], contacts: [], after: (core) => core.events.emit('undecryptable', { reason }) };
}

/** A receiver drops a typing signal older than this by its content time. */
const TYPING_MAX_AGE_MS = 10_000;

/** Acknowledged and dropped without a trace (a blocked name, a forgery, a full request list). */
function silentDrop(ops: StoreOp[] = []): Plan {
  return { outcome: 'dropped', ops, contacts: [], after: nothing };
}

function duplicate(ops: StoreOp[] = []): Plan {
  return { outcome: 'duplicate', ops, contacts: [], after: nothing };
}

/**
 * Receives one sealed envelope. Runs inside `core.queue` (callers wrap it). Resolves for every envelope that is now
 * safe to acknowledge; rejects only when the store fails (then nothing was written and the envelope must NOT be
 * acknowledged). Everything an envelope changes is written in one batch; events fire only after it resolved.
 *
 * `opts.skipNames` is the connection's set of claimed names whose request check failed: an envelope claiming one is
 * left unchecked at once (`retry`), and a `retry` adds its name.
 *
 * `opts.heldKey` names the held record this envelope was replayed from: every outcome deletes it (and counts it off
 * the contact's `heldCount`) in the same batch, except a re-hold, which keeps that record as it is.
 */
export async function processEnvelope(core: Core, envelope: Bytes, opts: { heldKey?: string; skipNames?: Set<string> } = {}): Promise<ReceiveOutcome> {
  const account = await requireSignedIn(core.store);
  const ours = storedIdentity(account.identityPrivateKey);
  const now = core.clock.now();

  const plan = await planEnvelope(core, account, ours, envelope, now, opts.skipNames);
  if (plan.outcome === 'retry') {
    if (plan.unchecked !== undefined) opts.skipNames?.add(plan.unchecked);
    return 'retry';
  }
  const ops = [...plan.ops];
  let contacts = plan.contacts;
  if (opts.heldKey !== undefined && plan.keepsHeld !== opts.heldKey) {
    const owner = heldOwner(opts.heldKey);
    const contact =
      contacts.find((c) => c.username === owner) ?? (await readJson<ContactRecord>(core.store, keys.contact(owner)));
    if (contact !== undefined) {
      const counted: ContactRecord = { ...contact, heldCount: Math.max(0, contact.heldCount - 1) };
      contacts = [...contacts.filter((c) => c.username !== owner), counted];
    }
    ops.push(del(opts.heldKey));
  }
  ops.push(...contacts.map((c) => put(keys.contact(c.username), c)));
  // A change of what the backup carries of a contact (its pin, a decision, the verification, the profile key) makes the
  // backup pending. A `changed` contact keeps its old pin there, and requests are never in it.
  for (const c of contacts) {
    const before = await readJson<ContactRecord>(core.store, keys.contact(c.username));
    if (backupChanges(before, c)) {
      ops.push(...(await backupDirtyOps(core)));
      break;
    }
  }
  const prune = await seenPruneOps(core, now);
  ops.push(...prune.ops);
  if (ops.length > 0) await core.store.batch(ops);
  if (prune.scanned) lastSeenPrune.set(core, now);
  plan.after(core);
  if (plan.replayFor !== undefined) await replayHeld(core, plan.replayFor);
  return plan.outcome;
}

/** Each held envelope of `username` through the receive path, oldest first; each outcome removes its record. */
export async function replayHeld(core: Core, username: string): Promise<void> {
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

/** The username of a `held/<u>/<n>` key. */
function heldOwner(heldKey: string): string {
  const prefix = 'held/';
  const slash = heldKey.lastIndexOf('/');
  if (!heldKey.startsWith(prefix) || slash <= prefix.length) throw new OrbitError('invalid_state');
  return heldKey.slice(prefix.length, slash);
}

/** At most one `seen/` scan per hour of clock time; markers older than `seenTtlMs` are deleted. */
async function seenPruneOps(core: Core, now: number): Promise<{ scanned: boolean; ops: StoreOp[] }> {
  const last = lastSeenPrune.get(core);
  if (last !== undefined && now - last < SEEN_PRUNE_INTERVAL_MS) return { scanned: false, ops: [] };
  const seen = await listJson<SeenRecord>(core.store, keys.seenPrefix);
  return { scanned: true, ops: seen.filter((e) => now - e.value.t > TIMING.seenTtlMs).map((e) => del(e.key)) };
}

type Decrypted =
  | { kind: 'ok'; session: Session; plaintext: Bytes; remoteKey: Bytes; used: number; usedOneTimePreKeyId: number }
  | { kind: 'duplicate' }
  | { kind: 'failed' };

/**
 * Decrypts with the retained sessions (`retained[0]` is the current one). `used` is the index of the session that
 * decrypted, or -1 for a new responder session built from a type-2 message with an unknown base key.
 */
function decrypt(ours: IdentityKeyPair, sealed: SealedSenderContent, retained: Session[], lookup: PreKeyLookup | undefined): Decrypted {
  const isDuplicate = (err: unknown): boolean => err instanceof CryptoError && err.code === 'duplicate_message';
  if (sealed.type === MessageType.Normal) {
    for (const [i, s] of retained.entries()) {
      try {
        const r = sessionDecrypt(s, sealed.body);
        return { kind: 'ok', session: r.session, plaintext: r.plaintext, remoteKey: s.remoteIdentityKey, used: i, usedOneTimePreKeyId: 0 };
      } catch (err) {
        // A replay is specific to the session whose chain it belongs to.
        if (isDuplicate(err)) return { kind: 'duplicate' };
      }
    }
    return { kind: 'failed' };
  }
  const used = matchingSession(sealed.body, retained);
  try {
    const r = decryptPreKeyMessage(ours, lookup ?? noPreKeys, sealed.body, used === -1 ? undefined : retained[used]);
    return {
      kind: 'ok',
      session: r.session,
      plaintext: r.plaintext,
      remoteKey: r.remoteIdentityKey,
      used,
      usedOneTimePreKeyId: r.usedOneTimePreKeyId,
    };
  } catch (err) {
    return isDuplicate(err) ? { kind: 'duplicate' } : { kind: 'failed' };
  }
}

/** Index of the retained session whose base key equals the type-2 body's, or -1. */
function matchingSession(body: Bytes, retained: Session[]): number {
  if (body.length < PREKEY_BASE_KEY_END) return -1;
  const baseKey = body.subarray(PREKEY_BASE_KEY_START, PREKEY_BASE_KEY_END);
  return retained.findIndex((s) => equal(s.baseKey, baseKey));
}

const noPreKeys: PreKeyLookup = { signedPreKey: () => undefined, oneTimePreKey: () => undefined };

/**
 * The device's sessions after `session` decrypted: it becomes current. A retained session that decrypted is promoted
 * (the old current moves to the front of `previous`); a new one pushes the old current to the front of `previous`.
 */
function nextSessions(retained: Session[], used: number, session: Session): DeviceSessions {
  const others = used === -1 ? retained : retained.filter((_, i) => i !== used);
  return { current: session, previous: others.slice(0, MAX_PREVIOUS_SESSIONS) };
}

async function planEnvelope(
  core: Core,
  account: AccountRecord,
  ours: IdentityKeyPair,
  envelope: Bytes,
  now: number,
  skipNames: Set<string> | undefined,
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
  const own = sender === account.username;
  // This device never sends to itself.
  if (own && deviceId === account.deviceId) return drop('unreadable');

  // A blocked name, or one whose request check already failed on this connection, is settled before any decryption.
  let existing: ContactRecord | undefined;
  if (!own) {
    if (skipNames?.has(sender) === true) return { outcome: 'retry', ops: [], contacts: [], after: nothing, unchecked: sender };
    existing = await readJson<ContactRecord>(store, keys.contact(sender));
    if (existing?.state === 'blocked') return silentDrop();
  }

  // Store reads happen outside the crypto calls, so a store failure rejects instead of dropping the envelope.
  const stored = await loadSessions(store, sender, deviceId);
  const retained = stored === undefined ? [] : [stored.current, ...stored.previous];
  const needsLookup = sealed.type === MessageType.PreKey && matchingSession(sealed.body, retained) === -1;
  const lookup = needsLookup ? await preKeyLookup(core) : undefined;

  const d = decrypt(ours, sealed, retained, lookup);
  // A ratchet replay: the envelope was stored before (a crash after the batch and before the ack).
  if (d.kind === 'duplicate') return duplicate();
  if (d.kind === 'failed') return drop('unreadable');

  // Decrypted but not acceptable: nothing is written, so the ratchet and the one-time prekey stay as they were.
  const content = decodeContent(d.plaintext);
  if (content === null) return drop('unsupported');
  if (content.kind === 'backup_key') {
    // Only another device of this account may hand over the backup key (the sealed sender holds the account identity).
    if (!own) return drop('unsupported');
    if (!equal(d.remoteKey, ours.signing.publicKey)) return drop('unreadable');
    // And it must be one of the account's listed devices (the own list, verified with our key).
    if (!(await ownDeviceListed(core, account, ours, deviceId))) return drop('unsupported');
    return backupKeyPlan(core, account, content.id, content.key, sender, deviceId, retained, d, now);
  }

  if (content.kind === 'contact_state') {
    // Only a listed device of this account hands over a decision, exactly as for the backup key.
    if (!own) return drop('unsupported');
    if (!equal(d.remoteKey, ours.signing.publicKey)) return drop('unreadable');
    if (!(await ownDeviceListed(core, account, ours, deviceId))) return drop('unsupported');
    return contactStatePlan(core, account, content, sender, deviceId, retained, d, now);
  }
  if (content.kind === 'settings') {
    if (!own) return drop('unsupported');
    if (!equal(d.remoteKey, ours.signing.publicKey)) return drop('unreadable');
    if (!(await ownDeviceListed(core, account, ours, deviceId))) return drop('unsupported');
    return settingsPlan(core, account, content, sender, deviceId, retained, d, now);
  }
  if (content.kind === 'read') {
    if (own) {
      // An own device's read sync: it names the conversation and comes from a listed device holding the account identity.
      if (content.conversation === undefined || normalizeUsername(content.conversation) === null) return drop('unsupported');
      if (!equal(d.remoteKey, ours.signing.publicKey)) return drop('unreadable');
      if (!(await ownDeviceListed(core, account, ours, deviceId))) return drop('unsupported');
      return readSyncPlan(core, content, normalizeUsername(content.conversation) as string, sender, deviceId, retained, d, now);
    }
    if (content.conversation !== undefined) return drop('unsupported');
    // A receipt counts only from a trusted contact under its pin; anything else is acknowledged and dropped.
    if (existing === undefined || existing.state !== 'trusted' || existing.identityKey !== toBase64Url(d.remoteKey)) return silentDrop();
    return readReceiptPlan(core, account, content, sender, deviceId, retained, d, now);
  }
  if (content.kind === 'typing') {
    if (own) return drop('unsupported');
    // The sealed sender name is not authenticated: anything but a trusted contact under its pin is dropped with NO
    // writes (no session, no prekey spent), or a forged PreKey signal could replace the contact's real session.
    if (existing === undefined || existing.state !== 'trusted' || existing.identityKey !== toBase64Url(d.remoteKey)) return silentDrop();
    // Never stored: the ratchet moves, and a fresh signal from a trusted contact under its pin is reported.
    const sessionOps = readSessionOps(sender, deviceId, retained, d);
    if (!currentSettings(account).typing || now - content.t > TYPING_MAX_AGE_MS) return silentDrop(sessionOps);
    return { outcome: 'dropped', ops: sessionOps, contacts: [], after: (c) => c.events.emit('typing', { username: sender }) };
  }
  if (content.kind !== 'profile_key' && content.kind !== 'text') return drop('unsupported');
  if (!own && content.kind === 'text' && content.syncTo !== undefined) return drop('unsupported');

  // A name with no record is a stranger, and so is an open request seen under another key: the server's signed record
  // of the name must vouch for this device and key. (A request never turns into `changed`: only a contact the user
  // accepted can have a key change to decide on.)
  const remoteKeyText0 = toBase64Url(d.remoteKey);
  const rekey = !own && existing?.state === 'request' && existing.identityKey !== remoteKeyText0;
  // A record with no pin (a chat started here before the first bundle, or a sync copy from another own device) takes
  // its pin from the first envelope, so the name is checked like a stranger's: the pin must not rest on a claim.
  const unpinned = !own && existing !== undefined && existing.identityKey === null && existing.state !== 'blocked';
  let stranger: Extract<StrangerVerdict, { verdict: 'ok' }> | undefined;
  let evict: StoreOp[] = [];
  if (!own && (existing === undefined || rekey || unpinned)) {
    if (existing === undefined) {
      // Only requests that hold a message count toward the cap (the others are not shown); the records of a request
      // list are bounded as a whole, so the oldest one without a message makes room.
      const requests = (await listJson<ContactRecord>(store, keys.contactPrefix)).map((e) => e.value).filter((c) => c.state === 'request');
      if (requests.filter((c) => (c.requestCount ?? 0) >= 1).length >= TIMING.maxOpenRequests) return silentDrop();
      if (requests.length >= TIMING.maxOpenRequests) {
        const oldest = requests.filter((c) => (c.requestCount ?? 0) === 0).sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0) || (a.username < b.username ? -1 : 1))[0];
        if (oldest === undefined) return silentDrop();
        evict = [del(keys.contact(oldest.username)), ...(await wipeOps(core, oldest.username, true))];
      }
    }
    const verdict = await lookupStranger(core, sender, deviceId, d.remoteKey);
    if (verdict.verdict === 'retry') return { outcome: 'retry', ops: [], contacts: [], after: nothing, unchecked: sender };
    if (verdict.verdict === 'forged') return silentDrop();
    stranger = verdict;
  }
  const strangerRecord = (): ContactRecord | undefined => {
    if (stranger === undefined) return existing;
    if (existing !== undefined && unpinned) {
      // Pinned now, in the state it had; the server's list is recorded.
      return { ...existing, identityKey: remoteKeyText0, listVersion: stranger.listVersion, deviceIds: stranger.deviceIds, updatedAt: now };
    }
    return {
      ...newContact(sender),
      state: 'request',
      identityKey: remoteKeyText0,
      listVersion: stranger.listVersion,
      deviceIds: stranger.deviceIds,
      requestCount: 0,
      updatedAt: now,
    };
  };

  if (rekey) {
    // The re-keyed request replaces the old one in one batch: nothing of the old key (sessions, held envelopes,
    // messages, seen markers) survives, and the new session starts from scratch.
    const fresh = { ...d, used: -1 };
    const plan =
      content.kind === 'profile_key'
        ? await profileKeyPlan(core, account, content.id, content.key, sender, deviceId, own, fresh, [], envelope, now, strangerRecord())
        : await textPlan(core, account, ours, content, sender, deviceId, own, fresh, [], envelope, now, strangerRecord());
    if (plan.outcome !== 'stored') return plan;
    const wipe: StoreOp[] = [];
    for (const prefix of [keys.sessionPrefix(sender), keys.heldPrefix(sender), keys.messagePrefix(sender), `${keys.seenPrefix}${sender}/`]) {
      for (const { key } of await store.list(prefix)) wipe.push(del(key));
    }
    wipe.push(...(await photoWipeOps(core, sender)));
    const after = plan.after;
    return {
      ...plan,
      ops: [...wipe, ...plan.ops],
      after: (c) => {
        after(c);
        if (content.kind === 'profile_key') c.events.emit('requestChanged', { username: sender });
      },
    };
  }

  const plan =
    content.kind === 'profile_key'
      ? await profileKeyPlan(core, account, content.id, content.key, sender, deviceId, own, d, retained, envelope, now, strangerRecord())
      : await textPlan(core, account, ours, content, sender, deviceId, own, d, retained, envelope, now, strangerRecord());
  return plan.outcome === 'stored' && evict.length > 0 ? { ...plan, ops: [...evict, ...plan.ops] } : plan;
}

/** Whether `deviceId` is on the account's own device list as the server holds it (verified with our key). A bad list is `false`. */
async function ownDeviceListed(core: Core, account: AccountRecord, ours: IdentityKeyPair, deviceId: number): Promise<boolean> {
  try {
    return verifiedList(account.username, ours, await core.api.devices(), account.ownListVersion ?? 0).ids.includes(deviceId);
  } catch (e) {
    if (e instanceof OrbitError && e.code === 'bad_response') return false;
    throw e;
  }
}

type TextContent = Extract<NonNullable<ReturnType<typeof decodeContent>>, { kind: 'text' }>;

/** A text from a contact, a request or an own device (a sync copy). */
async function textPlan(
  core: Core,
  account: AccountRecord,
  ours: IdentityKeyPair,
  content: TextContent,
  sender: string,
  deviceId: number,
  own: boolean,
  d: Extract<Decrypted, { kind: 'ok' }>,
  retained: Session[],
  envelope: Bytes,
  now: number,
  known: ContactRecord | undefined,
): Promise<Plan> {
  const { store } = core;
  const remoteKeyText = toBase64Url(d.remoteKey);
  let conversation: string;
  let contact: ContactRecord;
  if (own) {
    // Another device of this account: it must hold the account identity and name the conversation.
    if (!equal(d.remoteKey, ours.signing.publicKey)) return drop('unreadable');
    if (content.syncTo === undefined || content.syncTo === account.username) return drop('unsupported');
    conversation = content.syncTo;
    contact = (await readJson<ContactRecord>(store, keys.contact(conversation))) ?? newContact(conversation);
  } else {
    conversation = sender;
    contact = known ?? newContact(sender);
    if (contact.identityKey !== null && contact.identityKey !== remoteKeyText) {
      return hold(core, contact, remoteKeyText, envelope, now);
    }
  }

  const sessionOps: StoreOp[] = [putSessions(sender, deviceId, nextSessions(retained, d.used, d.session))];
  if (d.usedOneTimePreKeyId !== 0) sessionOps.push(del(keys.oneTimePreKey(d.usedOneTimePreKeyId)));
  // A copy of a message to a name that is blocked here (the decision has not arrived yet) is acknowledged and dropped.
  if (own && contact.state === 'blocked') return silentDrop(sessionOps);

  const seenKey = keys.seen(sender, content.id);
  if ((await store.get(seenKey)) !== undefined) {
    // Shown already: keep the session it came on (and spend its one-time prekey), store no second copy.
    return duplicate(sessionOps);
  }
  const isRequest = !own && contact.state === 'request';
  const heldBefore = contact.requestCount ?? 0;
  // A request keeps a bounded number of messages; the rest are acknowledged and dropped (the ratchet still advances).
  if (isRequest && heldBefore >= TIMING.maxRequestMessages) return silentDrop(sessionOps);

  const at = nextMessageAt(contact, now);
  const record: MessageRecord = {
    v: 1,
    id: content.id,
    conversation,
    direction: own ? 'out' : 'in',
    body: content.body,
    at,
    status: own ? 'sent' : 'received',
    reason: null,
    // A stranger's photo waits for the decision; any other incoming photo is fetched in the background.
    ...(content.photo === undefined
      ? {}
      : { photo: { width: content.photo.width, height: content.photo.height, state: isRequest ? 'request' : 'downloading', ref: content.photo } }),
  };
  const updated: ContactRecord = { ...contact, lastMessage: { at, id: content.id } };
  if (isRequest) updated.requestCount = heldBefore + 1;
  // A sync copy never touches the pin of the conversation's contact.
  if (!own && updated.identityKey === null) {
    updated.identityKey = remoteKeyText;
    updated.updatedAt = now;
  }

  const message = toMessage(record);
  return {
    outcome: 'stored',
    ops: [...sessionOps, put(keys.message(conversation, at, content.id), record), put(seenKey, { t: now } satisfies SeenRecord)],
    contacts: [updated],
    after: (c) => {
      c.events.emit('message', { message });
      if (record.photo?.state === 'downloading') c.photos.start(conversation, at, content.id);
      if (isRequest) c.events.emit(heldBefore === 0 ? 'requestReceived' : 'requestChanged', { username: sender });
    },
  };
}

/**
 * A contact's profile key: stored on their record (pinning the sender's key on first sight, as a text does), with no
 * message and no event. A key other than the pin is held like any envelope. From an own device it replaces the
 * account's profile key (already registered by the sender). The key is never logged.
 */
async function profileKeyPlan(
  core: Core,
  account: AccountRecord,
  id: string,
  key: string,
  sender: string,
  deviceId: number,
  own: boolean,
  d: Extract<Decrypted, { kind: 'ok' }>,
  retained: Session[],
  envelope: Bytes,
  now: number,
  known: ContactRecord | undefined,
): Promise<Plan> {
  const { store } = core;
  const remoteKeyText = toBase64Url(d.remoteKey);
  let contact: ContactRecord | undefined;
  if (own) {
    const ours = storedIdentity(account.identityPrivateKey);
    if (!equal(d.remoteKey, ours.signing.publicKey)) return drop('unreadable');
    // The key replaces the account's: only a listed device may hand it over (a removed one still holds the identity).
    if (!(await ownDeviceListed(core, account, ours, deviceId))) return drop('unsupported');
  } else {
    contact = known ?? newContact(sender);
    if (contact.identityKey !== null && contact.identityKey !== remoteKeyText) return hold(core, contact, remoteKeyText, envelope, now);
  }
  const sessionOps: StoreOp[] = [putSessions(sender, deviceId, nextSessions(retained, d.used, d.session))];
  if (d.usedOneTimePreKeyId !== 0) sessionOps.push(del(keys.oneTimePreKey(d.usedOneTimePreKeyId)));
  const seenKey = keys.seen(sender, id);
  if ((await store.get(seenKey)) !== undefined) return duplicate(sessionOps);
  const ops = [...sessionOps, put(seenKey, { t: now } satisfies SeenRecord)];
  if (contact === undefined) {
    // Another device of this account rotated the key: it registered the token, so this device only adopts the key. Any
    // rotation of our own that is still pending is superseded.
    const { rotationPending: _superseded, ...rest } = account;
    return {
      outcome: 'stored',
      ops: [...ops, put(keys.account, withBackupDirty(core, { ...rest, profileKey: key, deliveryTokenRegistered: true, profileKeyShared: true }) satisfies AccountRecord)],
      contacts: [],
      after: nothing,
    };
  }
  const updated: ContactRecord = { ...contact, profileKey: key };
  if (updated.identityKey === null) {
    updated.identityKey = remoteKeyText;
    updated.updatedAt = now;
  }
  return { outcome: 'stored', ops, contacts: [updated], after: nothing };
}

/**
 * An own device's new backup key: kept on the account (no longer outdated) and the backup marked pending, so the next
 * upload carries this device's contacts under it. No message, no conversation, no event; the key is never logged.
 */
async function backupKeyPlan(
  core: Core,
  account: AccountRecord,
  id: string,
  key: string,
  sender: string,
  deviceId: number,
  retained: Session[],
  d: Extract<Decrypted, { kind: 'ok' }>,
  now: number,
): Promise<Plan> {
  const sessionOps: StoreOp[] = [putSessions(sender, deviceId, nextSessions(retained, d.used, d.session))];
  if (d.usedOneTimePreKeyId !== 0) sessionOps.push(del(keys.oneTimePreKey(d.usedOneTimePreKeyId)));
  const seenKey = keys.seen(sender, id);
  if ((await core.store.get(seenKey)) !== undefined) return duplicate(sessionOps);
  const { backupKeyOutdated: _cleared, ...rest } = account;
  return {
    outcome: 'stored',
    ops: [
      ...sessionOps,
      put(keys.account, { ...rest, backupKey: key, backupDirty: true } satisfies AccountRecord),
      put(seenKey, { t: now } satisfies SeenRecord),
    ],
    contacts: [],
    after: (c) => c.backupChanged?.(),
  };
}

type SettingsContent = Extract<NonNullable<ReturnType<typeof decodeContent>>, { kind: 'settings' }>;

/** The privacy switches from another own device: stored as they are, the backup marked, nothing queued (no echo). */
async function settingsPlan(
  core: Core,
  account: AccountRecord,
  content: SettingsContent,
  sender: string,
  deviceId: number,
  retained: Session[],
  d: Extract<Decrypted, { kind: 'ok' }>,
  now: number,
): Promise<Plan> {
  const sessionOps: StoreOp[] = [putSessions(sender, deviceId, nextSessions(retained, d.used, d.session))];
  if (d.usedOneTimePreKeyId !== 0) sessionOps.push(del(keys.oneTimePreKey(d.usedOneTimePreKeyId)));
  const seenKey = keys.seen(sender, content.id);
  if ((await core.store.get(seenKey)) !== undefined) return duplicate(sessionOps);
  return {
    outcome: 'stored',
    ops: [
      ...sessionOps,
      put(keys.account, withBackupDirty(core, { ...account, settings: { readReceipts: content.readReceipts, typing: content.typing } }) satisfies AccountRecord),
      put(seenKey, { t: now } satisfies SeenRecord),
    ],
    contacts: [],
    after: (c) => c.events.emit('settingsChanged', {}),
  };
}

type ReadContent = Extract<NonNullable<ReturnType<typeof decodeContent>>, { kind: 'read' }>;

/** The session writes every accepted or ignored `read` keeps (the ratchet advances either way). */
function readSessionOps(sender: string, deviceId: number, retained: Session[], d: Extract<Decrypted, { kind: 'ok' }>): StoreOp[] {
  const ops: StoreOp[] = [putSessions(sender, deviceId, nextSessions(retained, d.used, d.session))];
  if (d.usedOneTimePreKeyId !== 0) ops.push(del(keys.oneTimePreKey(d.usedOneTimePreKeyId)));
  return ops;
}

/** A contact's receipt: marks our outgoing messages it names `read`. Ignored (not stored, not shown) while receipts are off. */
async function readReceiptPlan(
  core: Core,
  account: AccountRecord,
  content: ReadContent,
  sender: string,
  deviceId: number,
  retained: Session[],
  d: Extract<Decrypted, { kind: 'ok' }>,
  now: number,
): Promise<Plan> {
  const sessionOps = readSessionOps(sender, deviceId, retained, d);
  const seenKey = keys.seen(sender, content.id);
  if ((await core.store.get(seenKey)) !== undefined) return duplicate(sessionOps);
  if (!currentSettings(account).readReceipts) return silentDrop(sessionOps);
  const named = new Set(content.ids);
  const changed: string[] = [];
  const ops: StoreOp[] = [...sessionOps, put(seenKey, { t: now } satisfies SeenRecord)];
  for (const { value: m } of await listJson<MessageRecord>(core.store, keys.messagePrefix(sender))) {
    if (m.direction !== 'out' || m.status === 'read' || m.status === 'failed' || !named.has(m.id)) continue;
    ops.push(put(keys.message(sender, m.at, m.id), { ...m, status: 'read', reason: null } satisfies MessageRecord));
    changed.push(m.id);
  }
  return {
    outcome: 'stored',
    ops,
    contacts: [],
    after: (c) => {
      if (changed.length > 0) c.events.emit('read', { conversation: sender, ids: changed });
    },
  };
}

/**
 * An own device's read sync: reports it and moves the receipt mark forward when the message is known here (so this
 * device never sends a receipt the other one did). `at` is the message's time if known, else the sync's content time.
 */
async function readSyncPlan(
  core: Core,
  content: ReadContent,
  conversation: string,
  sender: string,
  deviceId: number,
  retained: Session[],
  d: Extract<Decrypted, { kind: 'ok' }>,
  now: number,
): Promise<Plan> {
  const sessionOps = readSessionOps(sender, deviceId, retained, d);
  const seenKey = keys.seen(sender, content.id);
  if ((await core.store.get(seenKey)) !== undefined) return duplicate(sessionOps);
  const id = content.ids[0] as string;
  const ops: StoreOp[] = [...sessionOps, put(seenKey, { t: now } satisfies SeenRecord)];
  const contact = await readJson<ContactRecord>(core.store, keys.contact(conversation));
  const known = (await listJson<MessageRecord>(core.store, keys.messagePrefix(conversation))).map((e) => e.value).find((m) => m.direction === 'in' && m.id === id);
  const at = known?.at ?? content.t;
  const contacts: ContactRecord[] = [];
  if (known !== undefined && contact !== undefined && (contact.receiptedUpTo === undefined || known.at > contact.receiptedUpTo.at)) {
    contacts.push({ ...contact, receiptedUpTo: { at: known.at, id } });
  }
  return { outcome: 'stored', ops, contacts, after: (c) => c.events.emit('readElsewhere', { username: conversation, id, at }) };
}

type ContactStateContent = Extract<NonNullable<ReturnType<typeof decodeContent>>, { kind: 'contact_state' }>;

/**
 * A decision about one contact from another own device (spec 6.6): it mirrors the local operation's effects but queues
 * nothing (no echo) and never rotates the profile key (the deciding device did and shares the new key). It applies when
 * its `identityKey` is the local pin (or the new key of a `changed` contact, for an accept) or there is no local record
 * (then the record is created in that state, with the pin); a decision for any other key changes nothing.
 */
async function contactStatePlan(
  core: Core,
  account: AccountRecord,
  content: ContactStateContent,
  sender: string,
  deviceId: number,
  retained: Session[],
  d: Extract<Decrypted, { kind: 'ok' }>,
  now: number,
): Promise<Plan> {
  const { store } = core;
  const sessionOps: StoreOp[] = [putSessions(sender, deviceId, nextSessions(retained, d.used, d.session))];
  if (d.usedOneTimePreKeyId !== 0) sessionOps.push(del(keys.oneTimePreKey(d.usedOneTimePreKeyId)));
  const seenKey = keys.seen(sender, content.id);
  if ((await store.get(seenKey)) !== undefined) return duplicate(sessionOps);
  const seen = put(seenKey, { t: now } satisfies SeenRecord);
  const settled = (ops: StoreOp[] = [], contacts: ContactRecord[] = [], after: Plan['after'] = nothing, replayFor?: string): Plan => ({
    outcome: 'stored',
    ops: [...sessionOps, seen, ...ops],
    contacts,
    after,
    ...(replayFor === undefined ? {} : { replayFor }),
  });

  const name = normalizeUsername(content.username);
  if (name === null || name === account.username) return drop('unsupported');
  const key = content.identityKey;
  const local = await readJson<ContactRecord>(store, keys.contact(name));
  const verifiedFields = content.verified ? { verified: true, verifiedKey: key } : {};
  const clearVerified = (c: ContactRecord): ContactRecord => {
    const { verified: _v, verifiedKey: _k, ...rest } = c;
    return rest;
  };

  if (local === undefined) {
    // A name this device never heard of: recorded in the state it was decided in, with the pin.
    if (content.state === 'deleted') return settled();
    const record: ContactRecord = {
      ...newContact(name),
      identityKey: key,
      state: content.state === 'blocked' ? 'blocked' : 'trusted',
      updatedAt: now,
      ...(content.state === 'trusted' ? verifiedFields : {}),
    };
    return settled([], [record]);
  }
  if (local.identityKey === null && local.state === 'trusted') {
    // This device holds the name without a pin (a chat started on the other device, no answer yet): the decision
    // gives it its pin. The local history and counters stay unless the name is blocked.
    if (content.state === 'deleted') return settled();
    if (content.state === 'trusted') {
      return settled([], [{ ...clearVerified(local), identityKey: key, updatedAt: now, ...verifiedFields }]);
    }
    const ops = await wipeOps(core, name, true);
    for (const { key: outboxKey, value } of await listJson<{ to: string }>(store, keys.outboxPrefix)) {
      if (value.to === name) ops.push(del(outboxKey));
    }
    ops.push(...(await backupDirtyOps(core)));
    return settled(ops, [{ ...newContact(name), identityKey: key, state: 'blocked', updatedAt: now }]);
  }
  if (content.state === 'trusted' && local.state === 'changed' && local.changedKey === key && local.identityKey !== key) {
    // The other device accepted the new key: re-pin it here too and let the held envelopes in.
    const { ops, events } = await repinOps(core, local as ContactRecord & { changedKey: string }, content.verified);
    const backup = await backupDirtyOps(core);
    return settled([...ops, ...backup], [], (c) => {
      for (const e of events) c.events.emit('sent', e);
    }, name);
  }
  if (local.identityKey !== key) return settled();

  const wasRequest = local.state === 'request';
  const requestEvent: Plan['after'] = wasRequest ? (c) => c.events.emit('requestChanged', { username: name }) : nothing;
  if (content.state === 'trusted') {
    if (local.state === 'request') {
      // The deciding device queued our profile key; this one only adopts the decision.
      const released = await releaseRequestPhotos(core, name);
      return settled(
        released.ops,
        [{ ...clearVerified(acceptedRecord(local, now)), profileKeySent: true, ...verifiedFields }],
        (c) => {
          requestEvent(c);
          released.started();
        },
      );
    }
    if (local.state === 'blocked') return settled();
    return settled([], [{ ...clearVerified(local), ...verifiedFields }]);
  }
  if (content.state === 'blocked') {
    if (local.state === 'blocked') return settled();
    const ops = await wipeOps(core, name, true);
    for (const { key: outboxKey, value } of await listJson<{ to: string }>(store, keys.outboxPrefix)) {
      if (value.to === name) ops.push(del(outboxKey));
    }
    // A trusted or changed contact leaves the backup; a request was never in it.
    if (!wasRequest) ops.push(...(await backupDirtyOps(core)));
    const blocked: ContactRecord = {
      ...newContact(name),
      identityKey: key,
      state: 'blocked',
      updatedAt: now,
    };
    return settled(ops, [blocked], requestEvent);
  }
  // deleted: a request or a blocked name goes; a contact is not deleted this way.
  if (local.state !== 'request' && local.state !== 'blocked') return settled();
  const ops: StoreOp[] = [del(keys.contact(name)), ...(await wipeOps(core, name, false))];
  // A blocked name was in the backup; a request never was.
  if (local.state === 'blocked') ops.push(...(await backupDirtyOps(core)));
  return settled(ops, [], requestEvent);
}

/** Keeps the envelope of a contact whose key changed until the user decides; nothing is decrypted into the store. */
async function hold(core: Core, contact: ContactRecord, newKey: string, envelope: Bytes, now: number): Promise<Plan> {
  const username = contact.username;
  const envelopeText = toBase64Url(envelope);
  // A redelivery of an envelope that is already held does not spend another slot.
  const existing = (await listJson<HeldRecord>(core.store, keys.heldPrefix(username))).find((e) => e.value.envelope === envelopeText);
  if (existing !== undefined) {
    if (contact.state === 'changed') return { outcome: 'held', ops: [], contacts: [], after: nothing, keepsHeld: existing.key };
    // Replayed after an accept of another key: this key is a change of its own, and the record stays.
    return {
      outcome: 'held',
      ops: [],
      contacts: [{ ...contact, state: 'changed', changedKey: newKey, updatedAt: now }],
      after: (c) => c.events.emit('identityChanged', { username }),
      keepsHeld: existing.key,
    };
  }
  // A forger must not grow the store: further envelopes are acknowledged and dropped.
  if (contact.heldCount >= TIMING.maxHeldPerContact) return { outcome: 'dropped', ops: [], contacts: [], after: nothing };
  // A new key on offer is reported, also when it replaces another key on offer: anyone can claim the name, and the
  // user must not accept a key other than the one they were told about (spec §4.8).
  const report = contact.state !== 'changed' || contact.changedKey !== newKey;
  const updated: ContactRecord = {
    ...contact,
    state: 'changed',
    updatedAt: now,
    changedKey: newKey,
    heldCount: contact.heldCount + 1,
    nextHeld: contact.nextHeld + 1,
  };
  return {
    outcome: 'held',
    ops: [put(keys.held(username, contact.nextHeld), { envelope: envelopeText, at: now } satisfies HeldRecord)],
    contacts: [updated],
    after: (c) => {
      if (report) c.events.emit('identityChanged', { username });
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
