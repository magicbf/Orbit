import {
  createInitiatorSession,
  fromBase64Url,
  generateIdentityKeyPair,
  identityFromPrivateKey,
  randomBytes,
  sealSender,
  sessionEncrypt,
  toBase64Url,
  type Bytes,
  type IdentityKeyPair,
  type PreKeyBundle,
  type Session,
} from '@orbit/crypto';
import { CONTENT, encodeContent } from '@orbit/protocol';
import {
  keys,
  listJson,
  loadAccount,
  type OneTimePreKeyRecord,
  type SignedPreKeyRecord,
} from '../../src/state';
import type { Store } from '../../src/types';

export interface SendOptions {
  /** Message id; a fresh random one by default. */
  id?: string;
  syncTo?: string;
  /** The name claimed inside the sealed envelope; the peer's username by default. */
  senderUsername?: string;
  /** Sender clock in the content; 1 by default. */
  t?: number;
}

export interface RawOptions {
  /** Start a new session from this bundle (a type-2 envelope); otherwise the current session is used. */
  bundle?: PreKeyBundle;
  senderUsername?: string;
  /** Overrides the message type written into the sealed envelope (e.g. 3). */
  sealedType?: 1 | 2 | 3;
}

/** A fresh 16-byte message id in unpadded base64url. */
export function newMessageId(): string {
  return toBase64Url(randomBytes(16));
}

/** Arbitrary JSON padded the way inner content is padded (for invalid-content tests). */
export function padJson(value: unknown): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(value));
  const out = new Uint8Array(Math.ceil((json.length + 1) / CONTENT.padBucket) * CONTENT.padBucket);
  out.set(json);
  out[json.length] = 0x80;
  return out;
}

/**
 * A hand-driven second identity that builds real sealed-sender envelopes with `@orbit/crypto`, so the receive
 * path can be tested without a server. One session at a time, to the recipient of the last bundle.
 */
export class RawPeer {
  readonly identity: IdentityKeyPair;
  private session: Session | null = null;
  private recipientIdentityKey: Bytes | null = null;

  constructor(
    readonly username: string,
    readonly deviceId = 1,
    o: { identity?: IdentityKeyPair } = {},
  ) {
    this.identity = o.identity ?? generateIdentityKeyPair();
  }

  /** A peer that shares the identity stored in `store`'s account (another device of that account). */
  static async ownDevice(store: Store, deviceId: number): Promise<RawPeer> {
    const a = await loadAccount(store);
    if (a === undefined) throw new Error('no account');
    return new RawPeer(a.username, deviceId, { identity: identityFromPrivateKey(fromBase64Url(a.identityPrivateKey)) });
  }

  /**
   * The bundle a server would hand out for the client owning `store`: its identity, the newest signed prekey and one
   * one-time prekey (`otpId`; the lowest stored by default, `null` for none).
   */
  async bundleOf(store: Store, o: { otpId?: number | null } = {}): Promise<PreKeyBundle> {
    const a = await loadAccount(store);
    if (a === undefined) throw new Error('no account');
    const identity = identityFromPrivateKey(fromBase64Url(a.identityPrivateKey));
    const signed = (await listJson<SignedPreKeyRecord>(store, keys.signedPreKeyPrefix)).map((e) => e.value).at(-1);
    if (signed === undefined) throw new Error('no signed prekey');
    const bundle: PreKeyBundle = {
      identityKey: identity.signing.publicKey,
      signedPreKeyId: signed.id,
      signedPreKey: fromBase64Url(signed.publicKey),
      signedPreKeySignature: fromBase64Url(signed.signature),
    };
    if (o.otpId === null) return bundle;
    const otps = (await listJson<OneTimePreKeyRecord>(store, keys.oneTimePreKeyPrefix)).map((e) => e.value);
    const otp = o.otpId === undefined ? otps[0] : otps.find((k) => k.id === o.otpId);
    if (otp === undefined) throw new Error('no one-time prekey');
    return { ...bundle, oneTimePreKeyId: otp.id, oneTimePreKey: fromBase64Url(otp.publicKey) };
  }

  /** A type-2 envelope that starts a new session from `bundle`. */
  first(bundle: PreKeyBundle, text: string, o: SendOptions = {}): { envelope: Bytes; id: string } {
    const id = o.id ?? newMessageId();
    const envelope = this.raw(this.content(id, text, o), { bundle, ...this.sender(o) });
    return { envelope, id };
  }

  /** A type-1 follow-up on the current session (as after the recipient answered). */
  next(text: string, o: SendOptions = {}): { envelope: Bytes; id: string } {
    if (this.session === null) throw new Error('no session');
    this.session = { ...this.session, pending: null };
    const id = o.id ?? newMessageId();
    const envelope = this.raw(this.content(id, text, o), this.sender(o));
    return { envelope, id };
  }

  /** Arbitrary plaintext through a real session and sealed envelope. */
  raw(plaintext: Uint8Array, o: RawOptions = {}): Bytes {
    if (o.bundle !== undefined) {
      this.session = createInitiatorSession(this.identity, o.bundle);
      this.recipientIdentityKey = o.bundle.identityKey;
    }
    if (this.session === null || this.recipientIdentityKey === null) throw new Error('no session');
    const { session, type, body } = sessionEncrypt(this.session, plaintext);
    this.session = session;
    return sealSender(this.recipientIdentityKey, {
      senderUsername: o.senderUsername ?? this.username,
      senderDeviceId: this.deviceId,
      type: o.sealedType ?? type,
      body,
    });
  }

  private content(id: string, text: string, o: SendOptions): Uint8Array {
    return encodeContent({ id, t: o.t ?? 1, kind: 'text', body: text, ...(o.syncTo === undefined ? {} : { syncTo: o.syncTo }) });
  }

  private sender(o: SendOptions): { senderUsername?: string } {
    return o.senderUsername === undefined ? {} : { senderUsername: o.senderUsername };
  }
}
