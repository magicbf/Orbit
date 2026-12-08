import { ByteReader, concat, equal, fromBase64Url, toBase64Url, u32be, type Bytes } from './bytes';
import { CryptoError } from './errors';
import type { IdentityKeyPair, PreKeyBundle } from './identity';
import type { KeyPair } from './primitives';
import {
  initRatchetAsInitiator,
  initRatchetAsResponder,
  MAX_STORED_SKIPPED,
  ratchetDecrypt,
  ratchetEncrypt,
  type RatchetState,
  type SkippedKey,
} from './ratchet';
import { x3dhInitiate, x3dhRespond } from './x3dh';

export const MessageType = { Normal: 1, PreKey: 2, SenderKey: 3 } as const;

const PREKEY_VERSION = 0x01;
const SESSION_VERSION = 1;
const KEY_LEN = 32;
const PREKEY_HEADER_LEN = 1 + KEY_LEN + KEY_LEN + 4 + 4;
const MAX_U32 = 0xffffffff;

export interface PendingPreKey {
  signedPreKeyId: number;
  /** 0 means no one-time prekey was used. */
  oneTimePreKeyId: number;
  ephemeralPublic: Bytes;
  /** Our own Ed25519 identity public key (IK_A), sent in every PreKey message. */
  identityKey: Bytes;
}

export interface Session {
  version: 1;
  remoteIdentityKey: Bytes;
  /** The initiator's X3DH ephemeral public key (EK_A); identifies the session. */
  baseKey: Bytes;
  ratchet: RatchetState;
  /** Set on the initiator until the first message from the responder arrives. */
  pending: PendingPreKey | null;
}

export interface PreKeyLookup {
  signedPreKey(id: number): KeyPair | undefined;
  oneTimePreKey(id: number): KeyPair | undefined;
}

function clonePending(p: PendingPreKey | null): PendingPreKey | null {
  if (p === null) return null;
  return {
    signedPreKeyId: p.signedPreKeyId,
    oneTimePreKeyId: p.oneTimePreKeyId,
    ephemeralPublic: p.ephemeralPublic.slice(),
    identityKey: p.identityKey.slice(),
  };
}

/** A new session object around `ratchet`; the other fields are copied from `s`. */
function withRatchet(s: Session, ratchet: RatchetState, pending: PendingPreKey | null): Session {
  return {
    version: SESSION_VERSION,
    remoteIdentityKey: s.remoteIdentityKey.slice(),
    baseKey: s.baseKey.slice(),
    ratchet,
    pending: clonePending(pending),
  };
}

export function createInitiatorSession(ours: IdentityKeyPair, bundle: PreKeyBundle): Session {
  if (bundle.oneTimePreKeyId !== undefined) {
    // 0 means "none" on the wire, so a real one-time prekey must have a non-zero u32 id.
    u32be(bundle.oneTimePreKeyId);
    if (bundle.oneTimePreKeyId === 0) throw new CryptoError('bad_length', 'one-time prekey id 0 is reserved');
  }
  const x = x3dhInitiate(ours, bundle);
  const ratchet = initRatchetAsInitiator(x.sharedSecret, bundle.signedPreKey, x.associatedData);
  return {
    version: SESSION_VERSION,
    remoteIdentityKey: bundle.identityKey.slice(),
    baseKey: x.ephemeralPublic.slice(),
    ratchet,
    pending: {
      signedPreKeyId: x.signedPreKeyId,
      oneTimePreKeyId: x.oneTimePreKeyId ?? 0,
      ephemeralPublic: x.ephemeralPublic.slice(),
      identityKey: ours.signing.publicKey.slice(),
    },
  };
}

export function sessionEncrypt(session: Session, plaintext: Bytes): { session: Session; type: 1 | 2; body: Bytes } {
  const { state, message } = ratchetEncrypt(session.ratchet, plaintext);
  const next = withRatchet(session, state, session.pending);
  const p = session.pending;
  if (p === null) return { session: next, type: MessageType.Normal, body: message };
  const body = concat(
    Uint8Array.of(PREKEY_VERSION),
    p.identityKey,
    p.ephemeralPublic,
    u32be(p.signedPreKeyId),
    u32be(p.oneTimePreKeyId),
    message,
  );
  return { session: next, type: MessageType.PreKey, body };
}

interface PreKeyMessage {
  identityKey: Bytes;
  ephemeralPublic: Bytes;
  signedPreKeyId: number;
  oneTimePreKeyId: number;
  message: Bytes;
}

function parsePreKeyMessage(body: Bytes): PreKeyMessage {
  if (body.length >= 1 && body[0] !== PREKEY_VERSION) throw new CryptoError('bad_version');
  if (body.length < PREKEY_HEADER_LEN) throw new CryptoError('bad_length');
  const r = new ByteReader(body);
  r.u8();
  return {
    identityKey: r.bytes(KEY_LEN),
    ephemeralPublic: r.bytes(KEY_LEN),
    signedPreKeyId: r.u32(),
    oneTimePreKeyId: r.u32(),
    message: r.rest(),
  };
}

/**
 * Decrypts a PreKey (type 2) message. If `existing` was built from the same base key, the inner message is
 * decrypted with it (so replays fail with `duplicate_message`); otherwise a new responder session is built.
 * The caller deletes the used one-time prekey only after this succeeds, and decides whether a new session
 * replaces `existing`. `usedOneTimePreKeyId` 0 means nothing to delete; on the existing-session path it is always 0,
 * because the one-time prekey was already consumed when that session was created and the body's prekey ids are not
 * authenticated there.
 */
export function decryptPreKeyMessage(
  ours: IdentityKeyPair,
  lookup: PreKeyLookup,
  body: Bytes,
  existing?: Session,
): { session: Session; plaintext: Bytes; remoteIdentityKey: Bytes; usedOneTimePreKeyId: number } {
  const m = parsePreKeyMessage(body);

  if (existing !== undefined && equal(existing.baseKey, m.ephemeralPublic)) {
    // The identity key in the body is not authenticated on this path; it must match the session's.
    if (!equal(existing.remoteIdentityKey, m.identityKey)) throw new CryptoError('decrypt_failed');
    const { state, plaintext } = ratchetDecrypt(existing.ratchet, m.message);
    const session = withRatchet(existing, state, existing.pending);
    return {
      session,
      plaintext,
      remoteIdentityKey: session.remoteIdentityKey.slice(),
      usedOneTimePreKeyId: 0,
    };
  }

  const signedPreKey = lookup.signedPreKey(m.signedPreKeyId);
  if (signedPreKey === undefined) throw new CryptoError('unknown_prekey');
  let oneTimePreKey: KeyPair | undefined;
  if (m.oneTimePreKeyId !== 0) {
    oneTimePreKey = lookup.oneTimePreKey(m.oneTimePreKeyId);
    if (oneTimePreKey === undefined) throw new CryptoError('unknown_prekey');
  }
  const x = x3dhRespond(ours, signedPreKey, oneTimePreKey, m.identityKey, m.ephemeralPublic);
  const initial = initRatchetAsResponder(x.sharedSecret, signedPreKey, x.associatedData);
  const { state, plaintext } = ratchetDecrypt(initial, m.message);
  return {
    session: {
      version: SESSION_VERSION,
      remoteIdentityKey: m.identityKey.slice(),
      baseKey: m.ephemeralPublic.slice(),
      ratchet: state,
      pending: null,
    },
    plaintext,
    remoteIdentityKey: m.identityKey.slice(),
    usedOneTimePreKeyId: m.oneTimePreKeyId,
  };
}

/** Decrypts a Normal (type 1) message. Receiving proves the peer has the session, so `pending` is cleared. */
export function sessionDecrypt(session: Session, body: Bytes): { session: Session; plaintext: Bytes } {
  const { state, plaintext } = ratchetDecrypt(session.ratchet, body);
  return { session: withRatchet(session, state, null), plaintext };
}

// ---- Serialization ----

function b64OrNull(b: Bytes | null): string | null {
  return b === null ? null : toBase64Url(b);
}

export function serializeSession(s: Session): string {
  const r = s.ratchet;
  return JSON.stringify({
    version: s.version,
    remoteIdentityKey: toBase64Url(s.remoteIdentityKey),
    baseKey: toBase64Url(s.baseKey),
    ratchet: {
      rootKey: toBase64Url(r.rootKey),
      sendChainKey: b64OrNull(r.sendChainKey),
      recvChainKey: b64OrNull(r.recvChainKey),
      dhSelf: { publicKey: toBase64Url(r.dhSelf.publicKey), privateKey: toBase64Url(r.dhSelf.privateKey) },
      dhRemote: b64OrNull(r.dhRemote),
      ns: r.ns,
      nr: r.nr,
      pn: r.pn,
      skipped: r.skipped.map((k) => ({ dh: toBase64Url(k.dh), n: k.n, mk: toBase64Url(k.mk) })),
      ad: toBase64Url(r.ad),
      previousRemoteDh: r.previousRemoteDh.map(toBase64Url),
    },
    pending:
      s.pending === null
        ? null
        : {
            signedPreKeyId: s.pending.signedPreKeyId,
            oneTimePreKeyId: s.pending.oneTimePreKeyId,
            ephemeralPublic: toBase64Url(s.pending.ephemeralPublic),
            identityKey: toBase64Url(s.pending.identityKey),
          },
  });
}

type Obj = Record<string, unknown>;

function malformed(): CryptoError {
  return new CryptoError('bad_length', 'malformed session');
}

function obj(v: unknown): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw malformed();
  return v as Obj;
}

function arr(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw malformed();
  return v;
}

/** Decodes a base64url string; `len` (if given) is the required decoded length. */
function bytes(v: unknown, len?: number): Bytes {
  if (typeof v !== 'string') throw malformed();
  let out: Bytes;
  try {
    out = fromBase64Url(v);
  } catch {
    throw malformed();
  }
  if (len !== undefined && out.length !== len) throw malformed();
  return out;
}

function key(v: unknown): Bytes {
  return bytes(v, KEY_LEN);
}

function keyOrNull(v: unknown): Bytes | null {
  return v === null ? null : key(v);
}

/** Counters and ids: non-negative integers up to `max`. */
function int(v: unknown, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) throw malformed();
  return v;
}

/** Ratchet counters may reach 2^32 after the last u32 counter has been used. */
const MAX_COUNTER_VALUE = MAX_U32 + 1;

function parseSkipped(v: unknown): SkippedKey {
  const o = obj(v);
  return { dh: key(o.dh), n: int(o.n, MAX_U32), mk: key(o.mk) };
}

function parseRatchet(v: unknown): RatchetState {
  const o = obj(v);
  const dhSelf = obj(o.dhSelf);
  const skipped = arr(o.skipped).map(parseSkipped);
  if (skipped.length > MAX_STORED_SKIPPED) throw malformed();
  return {
    rootKey: key(o.rootKey),
    sendChainKey: keyOrNull(o.sendChainKey),
    recvChainKey: keyOrNull(o.recvChainKey),
    dhSelf: { publicKey: key(dhSelf.publicKey), privateKey: key(dhSelf.privateKey) },
    dhRemote: keyOrNull(o.dhRemote),
    ns: int(o.ns, MAX_COUNTER_VALUE),
    nr: int(o.nr, MAX_COUNTER_VALUE),
    pn: int(o.pn, MAX_COUNTER_VALUE),
    skipped,
    ad: bytes(o.ad),
    previousRemoteDh: arr(o.previousRemoteDh).map(key),
  };
}

function parsePending(v: unknown): PendingPreKey | null {
  if (v === null) return null;
  const o = obj(v);
  return {
    signedPreKeyId: int(o.signedPreKeyId, MAX_U32),
    oneTimePreKeyId: int(o.oneTimePreKeyId, MAX_U32),
    ephemeralPublic: key(o.ephemeralPublic),
    identityKey: key(o.identityKey),
  };
}

/** Throws `bad_version` on an unknown version and `bad_length` on malformed input. */
export function deserializeSession(json: string): Session {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw malformed();
  }
  const o = obj(parsed);
  if (o.version !== SESSION_VERSION) throw new CryptoError('bad_version');
  return {
    version: SESSION_VERSION,
    remoteIdentityKey: key(o.remoteIdentityKey),
    baseKey: key(o.baseKey),
    ratchet: parseRatchet(o.ratchet),
    pending: parsePending(o.pending),
  };
}
