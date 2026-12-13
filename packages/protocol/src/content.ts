import { LIMITS, normalizeUsername } from './constants';

export const CONTENT = { version: 1, maxBodyUnits: 8000, padBucket: 256, idLength: 22 } as const;

/** Points at an encrypted photo blob. `key` and `digest` are 32 bytes, unpadded base64url. */
export interface PhotoRef {
  blob: string;
  key: string;
  digest: string;
  size: number;
  width: number;
  height: number;
}

export interface TextContent {
  id: string;
  t: number;
  kind: 'text';
  body: string;
  syncTo?: string;
  photo?: PhotoRef;
}

/** Carries the account backup key to a newly linked device. `key` is 32 bytes, unpadded base64url. */
export interface BackupKeyContent {
  id: string;
  t: number;
  kind: 'backup_key';
  key: string;
}

/** Carries the sender's profile key to a contact. `key` is 32 bytes, unpadded base64url. */
export interface ProfileKeyContent {
  id: string;
  t: number;
  kind: 'profile_key';
  key: string;
}

export type ContactStateValue = 'trusted' | 'blocked' | 'deleted';

/** Tells the sender's other devices what was decided about one contact, for one identity key. */
export interface ContactStateContent {
  id: string;
  t: number;
  kind: 'contact_state';
  username: string;
  identityKey: string;
  state: ContactStateValue;
  verified: boolean;
}

/** Names messages the sender has read. `conversation` is set only on own-device sync. */
export interface ReadContent {
  id: string;
  t: number;
  kind: 'read';
  ids: string[];
  conversation?: string;
}

export interface TypingContent {
  id: string;
  t: number;
  kind: 'typing';
}

/** Tells the sender's other devices the privacy switches. */
export interface SettingsContent {
  id: string;
  t: number;
  kind: 'settings';
  readReceipts: boolean;
  typing: boolean;
}

export type MessageContent =
  | TextContent
  | BackupKeyContent
  | ProfileKeyContent
  | ContactStateContent
  | ReadContent
  | TypingContent
  | SettingsContent;

const MAX_READ_IDS = 100;
const NEW_FIELDS = ['ids', 'conversation', 'readReceipts', 'typing', 'photo'] as const;
const MAX_PHOTO_SIDE = 2048;
const PHOTO_FIELDS = ['blob', 'key', 'digest', 'size', 'width', 'height'];

const CONTACT_STATES: readonly unknown[] = ['trusted', 'blocked', 'deleted'];

// 32 bytes in unpadded base64url: 42 free characters, then one whose low 2 bits are zero.
const KEY_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const PAD_MARKER = 0x80;
// 16 bytes in unpadded base64url: 21 free characters, then one whose low 4 bits are zero.
const ID_PATTERN = /^[A-Za-z0-9_-]{21}[AQgw]$/;

function isInt(v: unknown, min: number, max: number): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}

function photoProblem(p: unknown): boolean {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return true;
  const o = p as Record<string, unknown>;
  if (Object.keys(o).some((k) => !PHOTO_FIELDS.includes(k))) return true;
  return (
    typeof o.blob !== 'string' || !ID_PATTERN.test(o.blob) ||
    typeof o.key !== 'string' || !KEY_PATTERN.test(o.key) ||
    typeof o.digest !== 'string' || !KEY_PATTERN.test(o.digest) ||
    !isInt(o.size, 1, LIMITS.maxBlobBytes) ||
    !isInt(o.width, 1, MAX_PHOTO_SIDE) ||
    !isInt(o.height, 1, MAX_PHOTO_SIDE)
  );
}

function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** The first problem with the fields, or null when all are valid. Never coerces. */
function problem(c: {
  id: unknown;
  t: unknown;
  kind: unknown;
  body?: unknown;
  syncTo?: unknown;
  key?: unknown;
  username?: unknown;
  identityKey?: unknown;
  state?: unknown;
  verified?: unknown;
  ids?: unknown;
  conversation?: unknown;
  readReceipts?: unknown;
  typing?: unknown;
  photo?: unknown;
}): string | null {
  if (typeof c.id !== 'string' || c.id.length !== CONTENT.idLength || !ID_PATTERN.test(c.id)) return 'id';
  if (typeof c.t !== 'number' || !Number.isSafeInteger(c.t) || c.t < 0) return 't';
  if (c.kind === 'read' || c.kind === 'typing' || c.kind === 'settings') {
    const own: Record<string, readonly string[]> = {
      read: ['ids', 'conversation'],
      typing: [],
      settings: ['readReceipts', 'typing'],
    };
    for (const k of ['body', 'syncTo', 'key', 'username', 'identityKey', 'state', 'verified', 'ids', 'conversation', 'readReceipts', 'typing', 'photo'] as const) {
      if (c[k] !== undefined && !own[c.kind]!.includes(k)) return 'extra';
    }
    if (c.kind === 'read') {
      if (!Array.isArray(c.ids) || c.ids.length < 1 || c.ids.length > MAX_READ_IDS) return 'ids';
      for (const i of c.ids as unknown[]) {
        if (typeof i !== 'string' || i.length !== CONTENT.idLength || !ID_PATTERN.test(i)) return 'ids';
      }
      if (c.conversation !== undefined && (typeof c.conversation !== 'string' || normalizeUsername(c.conversation) !== c.conversation)) {
        return 'conversation';
      }
    } else if (c.kind === 'settings') {
      if (typeof c.readReceipts !== 'boolean') return 'readReceipts';
      if (typeof c.typing !== 'boolean') return 'typing';
    }
    return null;
  }
  if (c.kind === 'backup_key' || c.kind === 'profile_key') {
    if (typeof c.key !== 'string' || !KEY_PATTERN.test(c.key)) return 'key';
    if (c.body !== undefined) return 'body';
    if (c.syncTo !== undefined) return 'syncTo';
    if (c.username !== undefined || c.identityKey !== undefined || c.state !== undefined || c.verified !== undefined) {
      return 'extra';
    }
    if (NEW_FIELDS.some((k) => c[k] !== undefined)) return 'extra';
    return null;
  }
  if (c.kind === 'contact_state') {
    if (typeof c.username !== 'string' || normalizeUsername(c.username) !== c.username) return 'username';
    if (typeof c.identityKey !== 'string' || !KEY_PATTERN.test(c.identityKey)) return 'identityKey';
    if (!CONTACT_STATES.includes(c.state)) return 'state';
    if (typeof c.verified !== 'boolean') return 'verified';
    if (c.body !== undefined) return 'body';
    if (c.syncTo !== undefined) return 'syncTo';
    if (c.key !== undefined) return 'key';
    if (NEW_FIELDS.some((k) => c[k] !== undefined)) return 'extra';
    return null;
  }
  if (c.kind !== 'text') return 'kind';
  if (c.key !== undefined) return 'key';
  if (NEW_FIELDS.some((k) => k !== 'photo' && c[k] !== undefined)) return 'extra';
  if (c.username !== undefined || c.identityKey !== undefined || c.state !== undefined || c.verified !== undefined) {
    return 'extra';
  }
  if (c.photo !== undefined && photoProblem(c.photo)) return 'photo';
  if (typeof c.body !== 'string' || c.body.length < (c.photo !== undefined ? 0 : 1) || c.body.length > CONTENT.maxBodyUnits || !isWellFormed(c.body)) {
    return 'body';
  }
  if (c.syncTo !== undefined && (typeof c.syncTo !== 'string' || normalizeUsername(c.syncTo) !== c.syncTo)) {
    return 'syncTo';
  }
  return null;
}

/** Throws RangeError for an invalid field. Output length is a multiple of 256: JSON UTF-8, then 0x80, then zeros. */
export function encodeContent(c: MessageContent): Uint8Array {
  const bad = problem(c);
  if (bad !== null) throw new RangeError(`invalid content ${bad}`);
  const wire: Record<string, unknown> = { v: CONTENT.version, id: c.id, t: c.t, kind: c.kind };
  if (c.kind === 'backup_key' || c.kind === 'profile_key') {
    wire.key = c.key;
  } else if (c.kind === 'read') {
    wire.ids = c.ids;
    if (c.conversation !== undefined) wire.conversation = c.conversation;
  } else if (c.kind === 'settings') {
    wire.readReceipts = c.readReceipts;
    wire.typing = c.typing;
  } else if (c.kind === 'typing') {
    // no fields
  } else if (c.kind === 'contact_state') {
    wire.username = c.username;
    wire.identityKey = c.identityKey;
    wire.state = c.state;
    wire.verified = c.verified;
  } else {
    wire.body = c.body;
    if (c.syncTo !== undefined) wire.syncTo = c.syncTo;
    if (c.photo !== undefined) {
      const { blob, key, digest, size, width, height } = c.photo;
      wire.photo = { blob, key, digest, size, width, height };
    }
  }
  const json = new TextEncoder().encode(JSON.stringify(wire));
  const length = Math.ceil((json.length + 1) / CONTENT.padBucket) * CONTENT.padBucket;
  const out = new Uint8Array(length);
  out.set(json);
  out[json.length] = PAD_MARKER;
  return out;
}

/** null for anything that is not a valid version-1 content. Never throws. */
export function decodeContent(bytes: Uint8Array): MessageContent | null {
  try {
    if (bytes.length === 0 || bytes.length % CONTENT.padBucket !== 0) return null;
    let end = bytes.length - 1;
    while (end >= 0 && bytes[end] === 0) end--;
    if (end < 0 || bytes[end] !== PAD_MARKER) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    if (o.v !== CONTENT.version) return null;
    if (problem({
        id: o.id, t: o.t, kind: o.kind, body: o.body, syncTo: o.syncTo, key: o.key,
        username: o.username, identityKey: o.identityKey, state: o.state, verified: o.verified,
        ids: o.ids, conversation: o.conversation, readReceipts: o.readReceipts, typing: o.typing, photo: o.photo,
      }) !== null
    ) {
      return null;
    }
    if (o.kind === 'backup_key' || o.kind === 'profile_key') {
      return { id: o.id as string, t: o.t as number, kind: o.kind, key: o.key as string };
    }
    if (o.kind === 'read') {
      const out: ReadContent = { id: o.id as string, t: o.t as number, kind: 'read', ids: [...(o.ids as string[])] };
      if (o.conversation !== undefined) out.conversation = o.conversation as string;
      return out;
    }
    if (o.kind === 'typing') return { id: o.id as string, t: o.t as number, kind: 'typing' };
    if (o.kind === 'settings') {
      return {
        id: o.id as string,
        t: o.t as number,
        kind: 'settings',
        readReceipts: o.readReceipts as boolean,
        typing: o.typing as boolean,
      };
    }
    if (o.kind === 'contact_state') {
      return {
        id: o.id as string,
        t: o.t as number,
        kind: 'contact_state',
        username: o.username as string,
        identityKey: o.identityKey as string,
        state: o.state as ContactStateValue,
        verified: o.verified as boolean,
      };
    }
    const out: TextContent = { id: o.id as string, t: o.t as number, kind: 'text', body: o.body as string };
    if (o.syncTo !== undefined) out.syncTo = o.syncTo as string;
    if (o.photo !== undefined) {
      const p = o.photo as PhotoRef;
      out.photo = { blob: p.blob, key: p.key, digest: p.digest, size: p.size, width: p.width, height: p.height };
    }
    return out;
  } catch {
    return null;
  }
}
