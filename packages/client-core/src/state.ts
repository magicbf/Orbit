import { deserializeSession, serializeSession, type Session } from '@orbit/crypto';
import type { PhotoRef } from '@orbit/protocol';
import { OrbitError } from './errors';
import type { Message, Store, StoreOp } from './types';

// Every binary value in these records is an unpadded base64url string.

function pad(n: number, width: number): string {
  // Fixed-width decimal so that lexicographic key order equals numeric order.
  if (!Number.isSafeInteger(n) || n < 0) throw new OrbitError('invalid_state');
  const s = String(n);
  if (s.length > width) throw new OrbitError('invalid_state');
  return s.padStart(width, '0');
}

export const keys = {
  account: 'account',
  pendingSignup: 'pending-signup',
  awaitingIdentity: 'awaiting-identity',
  signedPreKey: (id: number): string => `prekey/signed/${pad(id, 10)}`,
  oneTimePreKey: (id: number): string => `prekey/otp/${pad(id, 10)}`,
  signedPreKeyPrefix: 'prekey/signed/',
  oneTimePreKeyPrefix: 'prekey/otp/',
  contact: (u: string): string => `contact/${u}`,
  contactPrefix: 'contact/',
  session: (u: string, deviceId: number): string => `session/${u}/${pad(deviceId, 10)}`,
  sessionPrefix: (u: string): string => `session/${u}/`,
  message: (conv: string, at: number, id: string): string => `message/${conv}/${pad(at, 15)}-${id}`,
  messagePrefix: (conv: string): string => `message/${conv}/`,
  seen: (sender: string, id: string): string => `seen/${sender}/${id}`,
  seenPrefix: 'seen/',
  outbox: (at: number, id: string): string => `outbox/${pad(at, 15)}-${id}`,
  outboxPrefix: 'outbox/',
  held: (u: string, n: number): string => `held/${u}/${pad(n, 6)}`,
  heldPrefix: (u: string): string => `held/${u}/`,
  /** The plain JPEG of a photo message (unpadded base64url); namespaced, as a message id is chosen by its sender. */
  photo: (conv: string, direction: 'in' | 'out', id: string): string => `photo/${conv}/${direction}/${id}`,
  photoPrefix: (conv: string): string => `photo/${conv}/`,
} as const;

export interface AccountRecord {
  v: 1;
  username: string;
  /** 64-byte Ed25519 secret. */
  identityPrivateKey: string;
  deviceId: number | null;
  token: string | null;
  /** Which login steps remain. */
  setup: 'complete' | 'keys' | 'list';
  nextSignedPreKeyId: number;
  nextOneTimePreKeyId: number;
  /** A device id a failed logout could not remove. */
  leftoverDeviceId: number | null;
  /** The backup high-water mark: the highest backup version read or written. */
  backupVersion: number;
  /** 32 bytes, base64url: the key the backup box is sealed with. */
  backupKey?: string;
  /** The own-list high-water mark: the highest version seen; absent until one has been. */
  ownListVersion?: number;
  /** A pin or the own-list mark changed since the last upload of the backup. */
  backupDirty?: boolean;
  /** The stored backup key did not open the server's backup; cleared once a key opens it again. */
  backupKeyOutdated?: boolean;
  /**
   * Id of the newest signed prekey the server is known to hold. Absent means the newest unretired one, which is
   * what sign-up and login upload; only a rotation whose upload is still open sets it to an older id.
   */
  signedPreKeyUploaded?: number;
  /** 32 bytes, base64url: this account's profile key; absent until one is generated. */
  profileKey?: string;
  /** The delivery token derived from the profile key is registered with the server. */
  deliveryTokenRegistered?: boolean;
  /** A key rotation after a block is still to be finished. */
  rotationPending?: boolean;
  /** Existing contacts got the profile key once. */
  profileKeyShared?: boolean;
  /** The privacy switches; absent reads as both on. */
  settings?: { readReceipts: boolean; typing: boolean };
}

export interface SignedPreKeyRecord {
  id: number;
  privateKey: string;
  publicKey: string;
  signature: string;
  createdAt: number;
  retiredAt: number | null;
}

export interface OneTimePreKeyRecord {
  id: number;
  privateKey: string;
  publicKey: string;
}

export interface PendingSignupRecord {
  v: 1;
  username: string;
  salt: string;
  identityPrivateKey: string;
  backup: string;
  /** 32 bytes, base64url: moves to the account record at confirm. Absent in records from before backup v2. */
  backupKey?: string;
  createdAt: number;
}

/** A device that has asked to be linked and waits for the identity key to arrive. */
export interface AwaitingIdentityRecord {
  v: 1;
  username: string;
  deviceId: number;
  token: string;
}

export interface ContactRecord {
  v: 1;
  username: string;
  /** Pinned; null until first seen. */
  identityKey: string | null;
  state: 'trusted' | 'changed' | 'request' | 'blocked';
  /** The new key while state is 'changed'. */
  changedKey: string | null;
  /** Cache from the last verified bundle. */
  listVersion: number;
  deviceIds: number[];
  heldCount: number;
  nextHeld: number;
  lastMessage: { at: number; id: string } | null;
  /** When `identityKey` or `state` last changed; absent reads as 0. */
  updatedAt?: number;
  /** 32 bytes, base64url: the contact's profile key, once received. */
  profileKey?: string;
  /** The user compared safety codes with this contact. */
  verified?: boolean;
  /** The identity key that was verified. */
  verifiedKey?: string;
  /** How many messages arrived while the state is 'request'. */
  requestCount?: number;
  /** A `profile_key` with our profile key was queued to this contact. */
  profileKeySent?: boolean;
  /** Incoming messages up to this one are covered by a read receipt (sent, or skipped while receipts were off). */
  receiptedUpTo?: { at: number; id: string };
}

export interface MessageRecord {
  v: 1;
  id: string;
  conversation: string;
  direction: 'in' | 'out';
  body: string;
  at: number;
  status: Message['status'];
  reason: string | null;
  /** A photo message; `ref` is kept for received photos and for retries. */
  photo?: { width: number; height: number; state: 'downloading' | 'ready' | 'failed' | 'request'; ref?: PhotoRef; tries?: number };
}

export interface SeenRecord {
  t: number;
}

export interface HeldRecord {
  envelope: string;
  at: number;
}

export interface OutboxLeg {
  target: string;
  syncTo?: string;
  version: number;
  envelopes: { deviceId: number; envelope: string }[];
  done: boolean;
}

export interface OutboxRecord {
  v: 1;
  id: string;
  at: number;
  to: string;
  /** Absent for a text message. A `backup_key` entry has no message and only own-device sync legs. */
  kind?: 'text' | 'backup_key' | 'profile_key' | 'contact_state' | 'settings' | 'read';
  /** Only a `contact_state` entry: the decision it hands to the own devices (nothing secret). */
  contactState?: { username: string; identityKey: string; state: 'trusted' | 'blocked' | 'deleted'; verified: boolean };
  /** Only a `settings` entry: the switches it hands to the own devices. */
  settings?: { readReceipts: boolean; typing: boolean };
  /** Only a `read` entry: the message ids it covers; `conversation` and `upToAt` only for the own-device sync. */
  read?: { ids: string[]; conversation?: string; upToAt?: number };
  /** Only a text entry with a photo: `ref` and `uploadedAt` are set once the encrypted photo is uploaded. */
  photo?: { width: number; height: number; ref?: PhotoRef; uploadedAt?: number };
  legs: OutboxLeg[];
  attempts: number;
  nextAttemptAt: number;
  reason: string | null;
  staleStreak: number;
}

export function put(key: string, value: unknown): StoreOp {
  return { type: 'put', key, value: JSON.stringify(value) };
}

export function del(key: string): StoreOp {
  return { type: 'del', key };
}

function parse<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    // Never echo stored content: it may hold keys or message text.
    throw new OrbitError('invalid_state');
  }
}

export async function readJson<T>(store: Store, key: string): Promise<T | undefined> {
  const text = await store.get(key);
  return text === undefined ? undefined : parse<T>(text);
}

export async function listJson<T>(store: Store, prefix: string): Promise<{ key: string; value: T }[]> {
  const entries = await store.list(prefix);
  return entries.map((e) => ({ key: e.key, value: parse<T>(e.value) }));
}

export function loadAccount(store: Store): Promise<AccountRecord | undefined> {
  return readJson<AccountRecord>(store, keys.account);
}

export async function requireSignedIn(store: Store): Promise<AccountRecord & { deviceId: number; token: string }> {
  const a = await loadAccount(store);
  if (a === undefined || typeof a.deviceId !== 'number' || typeof a.token !== 'string') throw new OrbitError('not_signed_in');
  return a as AccountRecord & { deviceId: number; token: string };
}

export function newContact(username: string): ContactRecord {
  return {
    v: 1,
    username,
    identityKey: null,
    state: 'trusted',
    changedKey: null,
    listVersion: 0,
    deviceIds: [],
    heldCount: 0,
    nextHeld: 0,
    lastMessage: null,
  };
}

/** The public form of a stored message; `cursor` is the part of its key after the conversation prefix. */
export function toMessage(r: MessageRecord): Message {
  const m: Message = {
    id: r.id,
    conversation: r.conversation,
    direction: r.direction,
    body: r.body,
    at: r.at,
    cursor: keys.message(r.conversation, r.at, r.id).slice(keys.messagePrefix(r.conversation).length),
    status: r.status,
  };
  if (r.reason !== null) m.reason = r.reason;
  if (r.photo !== undefined) m.photo = { width: r.photo.width, height: r.photo.height, state: r.photo.state };
  return m;
}

/**
 * The sessions kept for one remote device: `current` (used to encrypt) and up to `MAX_PREVIOUS_SESSIONS` earlier
 * ones (newest first), kept so that messages on a session the peer still uses (e.g. after both sides started a
 * session at the same time) still decrypt. Each is in `serializeSession` form.
 */
export interface SessionRecord {
  v: 1;
  current: string;
  previous: string[];
}

export const MAX_PREVIOUS_SESSIONS = 2;

export interface DeviceSessions {
  current: Session;
  /** Newest first. */
  previous: Session[];
}

export async function loadSessions(store: Store, u: string, deviceId: number): Promise<DeviceSessions | undefined> {
  const r = await readJson<SessionRecord>(store, keys.session(u, deviceId));
  if (r === undefined) return undefined;
  try {
    if (r.v !== 1 || typeof r.current !== 'string' || !Array.isArray(r.previous)) throw new OrbitError('invalid_state');
    return { current: deserializeSession(r.current), previous: r.previous.map((p) => deserializeSession(p)) };
  } catch {
    throw new OrbitError('invalid_state');
  }
}

/** Writes `current` and at most `MAX_PREVIOUS_SESSIONS` of `previous` (the oldest beyond that are dropped). */
export function putSessions(u: string, deviceId: number, s: DeviceSessions): StoreOp {
  const record: SessionRecord = {
    v: 1,
    current: serializeSession(s.current),
    previous: s.previous.slice(0, MAX_PREVIOUS_SESSIONS).map((p) => serializeSession(p)),
  };
  return put(keys.session(u, deviceId), record);
}
