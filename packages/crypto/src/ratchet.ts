import { ByteReader, concat, equal, u32be, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { aeadDecrypt, aeadEncrypt, hkdf, hmacSha256, x25519, x25519KeyPair, type KeyPair } from './primitives';

/** Maximum number of message keys skipped in one chain by a single message. */
export const MAX_SKIP = 1000;
/** Maximum number of skipped message keys kept; the oldest are dropped beyond this. */
export const MAX_STORED_SKIPPED = 2000;
/** Remote ratchet keys remembered after we ratchet past them, for duplicate detection. */
const MAX_PREVIOUS_REMOTE_DH = 32;

const VERSION = 0x01;
const KEY_LEN = 32;
const HEADER_LEN = 1 + KEY_LEN + 4 + 4;
const MAX_COUNTER = 0xffffffff;
const RATCHET_INFO = 'Orbit_Ratchet_v1';
const MESSAGE_KEYS_INFO = 'Orbit_MessageKeys_v1';
const CK_MESSAGE = Uint8Array.of(0x01);
const CK_CHAIN = Uint8Array.of(0x02);

export interface SkippedKey {
  dh: Bytes;
  n: number;
  mk: Bytes;
}

export interface RatchetState {
  rootKey: Bytes;
  sendChainKey: Bytes | null;
  recvChainKey: Bytes | null;
  dhSelf: KeyPair;
  dhRemote: Bytes | null;
  ns: number;
  nr: number;
  pn: number;
  /** Oldest first. */
  skipped: SkippedKey[];
  ad: Bytes;
  /** Remote ratchet public keys of chains we have ratcheted past, most recent last (at most 32). */
  previousRemoteDh: Bytes[];
}

interface Header {
  dh: Bytes;
  pn: number;
  n: number;
}

/** KDF_RK: HKDF with the root key as salt and the DH output as input key material. */
function kdfRoot(rk: Bytes, dhOut: Bytes): { rootKey: Bytes; chainKey: Bytes } {
  const out = hkdf(dhOut, rk, RATCHET_INFO, 2 * KEY_LEN);
  return { rootKey: out.slice(0, KEY_LEN), chainKey: out.slice(KEY_LEN) };
}

/** KDF_CK: message key and next chain key from a chain key. */
export function kdfChain(ck: Bytes): { mk: Bytes; nextCk: Bytes } {
  return { mk: hmacSha256(ck, CK_MESSAGE), nextCk: hmacSha256(ck, CK_CHAIN) };
}

function messageKey(mk: Bytes): Bytes {
  return hkdf(mk, new Uint8Array(0), MESSAGE_KEYS_INFO, KEY_LEN);
}

function encodeHeader(h: Header): Bytes {
  return concat(Uint8Array.of(VERSION), h.dh, u32be(h.pn), u32be(h.n));
}

function parseMessage(message: Bytes): { header: Header; headerBytes: Bytes; body: Bytes } {
  if (message.length >= 1 && message[0] !== VERSION) throw new CryptoError('bad_version');
  if (message.length < HEADER_LEN) throw new CryptoError('bad_length');
  const r = new ByteReader(message);
  r.u8();
  const dh = r.bytes(KEY_LEN);
  const pn = r.u32();
  const n = r.u32();
  const body = r.rest();
  return { header: { dh, pn, n }, headerBytes: message.slice(0, HEADER_LEN), body };
}

function copyOrNull(b: Bytes | null): Bytes | null {
  return b === null ? null : b.slice();
}

function cloneState(s: RatchetState): RatchetState {
  return {
    rootKey: s.rootKey.slice(),
    sendChainKey: copyOrNull(s.sendChainKey),
    recvChainKey: copyOrNull(s.recvChainKey),
    dhSelf: { publicKey: s.dhSelf.publicKey.slice(), privateKey: s.dhSelf.privateKey.slice() },
    dhRemote: copyOrNull(s.dhRemote),
    ns: s.ns,
    nr: s.nr,
    pn: s.pn,
    skipped: s.skipped.map((k) => ({ dh: k.dh.slice(), n: k.n, mk: k.mk.slice() })),
    ad: s.ad.slice(),
    previousRemoteDh: s.previousRemoteDh.map((dh) => dh.slice()),
  };
}

function requireLength(b: Bytes, len: number): void {
  if (b.length !== len) throw new CryptoError('bad_length');
}

export function initRatchetAsInitiator(sharedSecret: Bytes, theirSignedPreKey: Bytes, ad: Bytes): RatchetState {
  requireLength(sharedSecret, KEY_LEN);
  requireLength(theirSignedPreKey, KEY_LEN);
  const dhSelf = x25519KeyPair();
  const { rootKey, chainKey } = kdfRoot(sharedSecret, x25519(dhSelf.privateKey, theirSignedPreKey));
  return {
    rootKey,
    sendChainKey: chainKey,
    recvChainKey: null,
    dhSelf,
    dhRemote: theirSignedPreKey.slice(),
    ns: 0,
    nr: 0,
    pn: 0,
    skipped: [],
    ad: ad.slice(),
    previousRemoteDh: [],
  };
}

export function initRatchetAsResponder(sharedSecret: Bytes, ourSignedPreKey: KeyPair, ad: Bytes): RatchetState {
  requireLength(sharedSecret, KEY_LEN);
  requireLength(ourSignedPreKey.publicKey, KEY_LEN);
  requireLength(ourSignedPreKey.privateKey, KEY_LEN);
  return {
    rootKey: sharedSecret.slice(),
    sendChainKey: null,
    recvChainKey: null,
    dhSelf: { publicKey: ourSignedPreKey.publicKey.slice(), privateKey: ourSignedPreKey.privateKey.slice() },
    dhRemote: null,
    ns: 0,
    nr: 0,
    pn: 0,
    skipped: [],
    ad: ad.slice(),
    previousRemoteDh: [],
  };
}

export function ratchetEncrypt(state: RatchetState, plaintext: Bytes): { state: RatchetState; message: Bytes } {
  const ck = state.sendChainKey;
  if (ck === null) throw new CryptoError('not_initialized', 'cannot send before receiving');
  if (state.ns > MAX_COUNTER) throw new CryptoError('too_many_skipped', 'send counter exhausted');
  const s = cloneState(state);
  const { mk, nextCk } = kdfChain(ck);
  const headerBytes = encodeHeader({ dh: s.dhSelf.publicKey, pn: s.pn, n: s.ns });
  s.sendChainKey = nextCk;
  s.ns += 1;
  const message = concat(headerBytes, aeadEncrypt(messageKey(mk), plaintext, concat(s.ad, headerBytes)));
  return { state: s, message };
}

function findSkipped(s: RatchetState, h: Header): number {
  let found = -1;
  for (let i = 0; i < s.skipped.length; i++) {
    const k = s.skipped[i]!;
    if (k.n === h.n && equal(k.dh, h.dh)) found = i;
  }
  return found;
}

function storeSkipped(s: RatchetState, key: SkippedKey): void {
  s.skipped.push(key);
  if (s.skipped.length > MAX_STORED_SKIPPED) s.skipped.shift();
}

/** Advances the receiving chain to `until`, storing the skipped message keys. */
function skipMessageKeys(s: RatchetState, until: number): void {
  if (until - s.nr > MAX_SKIP) throw new CryptoError('too_many_skipped');
  if (s.recvChainKey === null || s.dhRemote === null) return;
  while (s.nr < until) {
    const { mk, nextCk } = kdfChain(s.recvChainKey);
    storeSkipped(s, { dh: s.dhRemote.slice(), n: s.nr, mk });
    s.recvChainKey = nextCk;
    s.nr += 1;
  }
}

function dhRatchet(s: RatchetState, h: Header): void {
  if (s.dhRemote !== null) {
    s.previousRemoteDh.push(s.dhRemote);
    if (s.previousRemoteDh.length > MAX_PREVIOUS_REMOTE_DH) s.previousRemoteDh.shift();
  }
  s.pn = s.ns;
  s.ns = 0;
  s.nr = 0;
  s.dhRemote = h.dh.slice();
  const recv = kdfRoot(s.rootKey, x25519(s.dhSelf.privateKey, s.dhRemote));
  s.rootKey = recv.rootKey;
  s.recvChainKey = recv.chainKey;
  s.dhSelf = x25519KeyPair();
  const send = kdfRoot(s.rootKey, x25519(s.dhSelf.privateKey, s.dhRemote));
  s.rootKey = send.rootKey;
  s.sendChainKey = send.chainKey;
}

function isPreviousRemote(s: RatchetState, dh: Bytes): boolean {
  let hit = false;
  for (const prev of s.previousRemoteDh) if (equal(prev, dh)) hit = true;
  return hit;
}

export function ratchetDecrypt(state: RatchetState, message: Bytes): { state: RatchetState; plaintext: Bytes } {
  const { header, headerBytes, body } = parseMessage(message);
  const aad = concat(state.ad, headerBytes);
  const s = cloneState(state);

  const idx = findSkipped(s, header);
  if (idx >= 0) {
    const mk = s.skipped[idx]!.mk;
    const plaintext = aeadDecrypt(messageKey(mk), body, aad);
    s.skipped.splice(idx, 1);
    return { state: s, plaintext };
  }

  if (s.dhRemote !== null && equal(header.dh, s.dhRemote)) {
    if (header.n < s.nr) throw new CryptoError('duplicate_message');
  } else if (isPreviousRemote(s, header.dh)) {
    throw new CryptoError('duplicate_message');
  } else {
    skipMessageKeys(s, header.pn);
    dhRatchet(s, header);
  }
  skipMessageKeys(s, header.n);
  // Only reachable by an initiator that has not yet received, for a header claiming our peer's signed prekey.
  if (s.recvChainKey === null) throw new CryptoError('decrypt_failed');
  const { mk, nextCk } = kdfChain(s.recvChainKey);
  s.recvChainKey = nextCk;
  s.nr += 1;
  const plaintext = aeadDecrypt(messageKey(mk), body, aad);
  return { state: s, plaintext };
}
