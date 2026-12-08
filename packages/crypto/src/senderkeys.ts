import { ByteReader, concat, u32be, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { aeadDecrypt, aeadEncrypt, ed25519KeyPair, hkdf, randomBytes, sign, verify } from './primitives';
import { kdfChain, MAX_SKIP, MAX_STORED_SKIPPED } from './ratchet';

/** Group size limit from the spec; enforced by client-core, not by the crypto core. */
export const MAX_GROUP_MEMBERS = 256;

const VERSION = 0x01;
const KEY_LEN = 32;
const GROUP_ID_LEN = 16;
const SIG_LEN = 64;
const AEAD_MIN_LEN = 24 + 16;
/** version || keyId || iteration */
const HEADER_LEN = 1 + 4 + 4;
const MIN_MESSAGE_LEN = HEADER_LEN + AEAD_MIN_LEN + SIG_LEN;
const DISTRIBUTION_LEN = HEADER_LEN + KEY_LEN + KEY_LEN;
const MAX_ITERATION = 0xffffffff;
const SENDER_KEY_INFO = 'Orbit_SenderKey_v1';

export interface SenderKeyState {
  keyId: number;
  /** Next iteration to be used (sender) or expected (receiver); `chainKey` is the chain key for it. */
  iteration: number;
  chainKey: Bytes;
  signingPublic: Bytes;
  /** Present only on the sender's own state. */
  signingPrivate: Bytes | null;
  /** Oldest first. */
  skipped: { iteration: number; mk: Bytes }[];
}

function cloneState(s: SenderKeyState): SenderKeyState {
  return {
    keyId: s.keyId,
    iteration: s.iteration,
    chainKey: s.chainKey.slice(),
    signingPublic: s.signingPublic.slice(),
    signingPrivate: s.signingPrivate === null ? null : s.signingPrivate.slice(),
    skipped: s.skipped.map((k) => ({ iteration: k.iteration, mk: k.mk.slice() })),
  };
}

function requireGroupId(groupId: Bytes): void {
  if (groupId.length !== GROUP_ID_LEN) throw new CryptoError('bad_length', 'groupId must be 16 bytes');
}

function aeadKey(mk: Bytes): Bytes {
  return hkdf(mk, new Uint8Array(0), SENDER_KEY_INFO, KEY_LEN);
}

function randomU32(): number {
  return new DataView(randomBytes(4).buffer).getUint32(0);
}

export function createSenderKey(): SenderKeyState {
  const signing = ed25519KeyPair();
  return {
    keyId: randomU32(),
    iteration: 0,
    chainKey: randomBytes(KEY_LEN),
    signingPublic: signing.publicKey,
    signingPrivate: signing.privateKey,
    skipped: [],
  };
}

/** 0x01 || u32 keyId || u32 iteration || chainKey(32) || signingPublic(32). */
export function encodeSenderKeyDistribution(s: SenderKeyState): Bytes {
  return concat(Uint8Array.of(VERSION), u32be(s.keyId), u32be(s.iteration), s.chainKey, s.signingPublic);
}

export function importSenderKeyDistribution(bytes: Bytes): SenderKeyState {
  if (bytes.length >= 1 && bytes[0] !== VERSION) throw new CryptoError('bad_version');
  if (bytes.length !== DISTRIBUTION_LEN) throw new CryptoError('bad_length');
  const r = new ByteReader(bytes);
  r.u8();
  const keyId = r.u32();
  const iteration = r.u32();
  const chainKey = r.bytes(KEY_LEN);
  const signingPublic = r.bytes(KEY_LEN);
  r.end();
  return { keyId, iteration, chainKey, signingPublic, signingPrivate: null, skipped: [] };
}

export function senderKeyEncrypt(
  state: SenderKeyState,
  groupId: Bytes,
  plaintext: Bytes,
): { state: SenderKeyState; message: Bytes } {
  requireGroupId(groupId);
  if (state.signingPrivate === null) throw new CryptoError('not_initialized', 'no signing key');
  // The last iteration is never used so the next-iteration counter stays a valid u32.
  if (state.iteration >= MAX_ITERATION) throw new CryptoError('too_many_skipped', 'iteration exhausted');
  const s = cloneState(state);
  const { mk, nextCk } = kdfChain(s.chainKey);
  const header = concat(Uint8Array.of(VERSION), u32be(s.keyId), u32be(s.iteration));
  s.chainKey = nextCk;
  s.iteration += 1;
  const body = concat(header, aeadEncrypt(aeadKey(mk), plaintext, concat(groupId, header)));
  const message = concat(body, sign(state.signingPrivate, body));
  return { state: s, message };
}

export function senderKeyDecrypt(
  state: SenderKeyState,
  groupId: Bytes,
  message: Bytes,
): { state: SenderKeyState; plaintext: Bytes } {
  requireGroupId(groupId);
  if (message.length < MIN_MESSAGE_LEN) throw new CryptoError('bad_length');
  if (message[0] !== VERSION) throw new CryptoError('bad_version');
  const r = new ByteReader(message);
  r.u8();
  const keyId = r.u32();
  const iteration = r.u32();
  const box = r.bytes(message.length - HEADER_LEN - SIG_LEN);
  const signature = r.bytes(SIG_LEN);
  r.end();

  if (keyId !== state.keyId) throw new CryptoError('wrong_sender_key');
  const signed = message.subarray(0, message.length - SIG_LEN);
  if (!verify(state.signingPublic, signed, signature)) throw new CryptoError('bad_signature');

  const s = cloneState(state);
  const ad = concat(groupId, message.subarray(0, HEADER_LEN));

  if (iteration < s.iteration) {
    const idx = s.skipped.findIndex((k) => k.iteration === iteration);
    if (idx < 0) throw new CryptoError('duplicate_message');
    const plaintext = aeadDecrypt(aeadKey(s.skipped[idx]!.mk), box, ad);
    s.skipped.splice(idx, 1);
    return { state: s, plaintext };
  }

  if (iteration - s.iteration > MAX_SKIP) throw new CryptoError('too_many_skipped');
  while (s.iteration < iteration) {
    const { mk, nextCk } = kdfChain(s.chainKey);
    s.skipped.push({ iteration: s.iteration, mk });
    if (s.skipped.length > MAX_STORED_SKIPPED) s.skipped.shift();
    s.chainKey = nextCk;
    s.iteration += 1;
  }
  const { mk, nextCk } = kdfChain(s.chainKey);
  const plaintext = aeadDecrypt(aeadKey(mk), box, ad);
  s.chainKey = nextCk;
  s.iteration += 1;
  return { state: s, plaintext };
}
