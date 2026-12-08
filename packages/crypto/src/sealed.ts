import { ByteReader, concat, u32be, u8, utf8, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { identityDhPublic, type IdentityKeyPair } from './identity';
import { aeadDecrypt, aeadEncrypt, hkdf, x25519, x25519KeyPair, type KeyPair } from './primitives';
import { MessageType } from './session';

const VERSION = 0x01;
const KEY_LEN = 32;
const BOX_MIN = 24 + 16; // nonce + tag
const SEAL_CONTEXT_PREFIX = 'Orbit_Seal_v1:';
const SEALED_SENDER_CONTEXT = 'sealed_sender';
const SEALED_SENDER_VERSION = 0x01;
const MAX_USERNAME_BYTES = 255;

export interface SealedSenderContent {
  senderUsername: string;
  senderDeviceId: number;
  type: 1 | 2 | 3;
  body: Bytes;
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Strict decode: malformed UTF-8 is an error, never rewritten to U+FFFD. */
function decodeUsername(b: Bytes): string {
  try {
    return STRICT_UTF8.decode(b);
  } catch {
    throw new CryptoError('bad_length', 'username is not valid UTF-8');
  }
}

function sealKey(shared: Bytes, ephPub: Bytes, recipientPub: Bytes, context: string): Bytes {
  return hkdf(shared, concat(ephPub, recipientPub), SEAL_CONTEXT_PREFIX + context, 32);
}

/** Anonymous public-key encryption to `recipientDhPublic`: 0x01 || ephPub || aeadBox. */
export function seal(recipientDhPublic: Bytes, plaintext: Bytes, context: string): Bytes {
  if (recipientDhPublic.length !== KEY_LEN) throw new CryptoError('bad_length');
  const eph = x25519KeyPair();
  const shared = x25519(eph.privateKey, recipientDhPublic);
  const key = sealKey(shared, eph.publicKey, recipientDhPublic, context);
  const box = aeadEncrypt(key, plaintext, concat(eph.publicKey, recipientDhPublic));
  return concat(Uint8Array.of(VERSION), eph.publicKey, box);
}

export function openSeal(recipient: KeyPair, box: Bytes, context: string): Bytes {
  if (recipient.privateKey.length !== KEY_LEN || recipient.publicKey.length !== KEY_LEN) {
    throw new CryptoError('bad_length');
  }
  // A truncated envelope must not reveal structure: report it like any other failure.
  if (box.length < 1 + KEY_LEN + BOX_MIN) throw new CryptoError('decrypt_failed');
  if (box[0] !== VERSION) throw new CryptoError('bad_version');
  const ephPub = box.subarray(1, 1 + KEY_LEN);
  let shared: Bytes;
  try {
    shared = x25519(recipient.privateKey, ephPub);
  } catch {
    // ephPub is attacker-controlled.
    throw new CryptoError('decrypt_failed');
  }
  const key = sealKey(shared, ephPub, recipient.publicKey, context);
  return aeadDecrypt(key, box.subarray(1 + KEY_LEN), concat(ephPub, recipient.publicKey));
}

function isMessageType(t: number): t is 1 | 2 | 3 {
  return t === MessageType.Normal || t === MessageType.PreKey || t === MessageType.SenderKey;
}

export function sealSender(recipientIdentityKey: Bytes, c: SealedSenderContent): Bytes {
  const name = utf8(c.senderUsername);
  if (name.length < 1 || name.length > MAX_USERNAME_BYTES) throw new CryptoError('bad_length');
  // Lone surrogates are encoded as U+FFFD by TextEncoder; reject rather than send a different name.
  if (decodeUsername(name) !== c.senderUsername) throw new CryptoError('bad_length');
  if (!isMessageType(c.type)) throw new CryptoError('bad_length');
  const inner = concat(
    Uint8Array.of(SEALED_SENDER_VERSION),
    u8(name.length),
    name,
    u32be(c.senderDeviceId),
    u8(c.type),
    c.body,
  );
  return seal(identityDhPublic(recipientIdentityKey), inner, SEALED_SENDER_CONTEXT);
}

export function openSealedSender(ours: IdentityKeyPair, envelope: Bytes): SealedSenderContent {
  const inner = openSeal(ours.dh, envelope, SEALED_SENDER_CONTEXT);
  const r = new ByteReader(inner);
  if (r.u8() !== SEALED_SENDER_VERSION) throw new CryptoError('bad_version');
  const nameLen = r.u8();
  if (nameLen < 1) throw new CryptoError('bad_length');
  const senderUsername = decodeUsername(r.bytes(nameLen));
  const senderDeviceId = r.u32();
  const type = r.u8();
  if (!isMessageType(type)) throw new CryptoError('bad_version');
  return { senderUsername, senderDeviceId, type, body: r.rest() };
}
