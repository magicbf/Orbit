import {
  createInitiatorSession,
  decryptPreKeyMessage,
  equal,
  fromBase64Url,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateSignedPreKey,
  identityFromPrivateKey,
  MessageType,
  openSealedSender,
  randomBytes,
  sealSender,
  sessionDecrypt,
  sessionEncrypt,
  toBase64Url,
  type Bytes,
  type IdentityKeyPair,
  type OneTimePreKey,
  type PreKeyBundle,
  type Session,
  type SignedPreKey,
} from '@orbit/crypto';
import { CONTENT, decodeContent, encodeContent, type MessageContent } from '@orbit/protocol';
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
  /** Index into `sessions` to encrypt with (0, the newest, by default). */
  session?: number;
}

export interface RawOptions {
  /** Start a new session from this bundle (a type-2 envelope); otherwise the current session is used. */
  bundle?: PreKeyBundle;
  senderUsername?: string;
  /** Overrides the message type written into the sealed envelope (e.g. 3). */
  sealedType?: 1 | 2 | 3;
  /** Index into `sessions` to encrypt with when no bundle is given (0 by default). */
  session?: number;
}

const senders = new WeakMap<Uint8Array, Bytes>();

/** The identity key of the raw peer that built `envelope` (so a test can record the pin a known contact would have). */
export function senderKeyOf(envelope: Uint8Array): Bytes | undefined {
  return senders.get(envelope);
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
 * path can be tested without a server. It talks to one recipient (the identity of the last bundle or sender) and
 * keeps every session with it, newest first; it can also act as responder (`ownBundle`, `receive`).
 */
export class RawPeer {
  readonly identity: IdentityKeyPair;
  /** Sessions with the recipient, newest first. */
  readonly sessions: Session[] = [];
  private recipientIdentityKey: Bytes | null = null;
  private signedPreKey: SignedPreKey | null = null;
  private oneTimePreKeys: OneTimePreKey[] = [];
  private nextOneTimePreKeyId = 1;

  constructor(
    readonly username: string,
    readonly deviceId = 1,
    o: { identity?: IdentityKeyPair; stranger?: boolean } = {},
  ) {
    this.identity = o.identity ?? generateIdentityKeyPair();
    this.stranger = o.stranger === true;
  }

  /**
   * Whether the request check applies to this peer. By default a peer is a stand-in for a contact the recipient already
   * knows (the test world records its name before delivery, as a conversation partner); `stranger: true` leaves the
   * name unknown, so that the check runs against the real server (tests of the request path use real accounts).
   */
  readonly stranger: boolean;

  /** A peer that shares the identity stored in `store`'s account (another device of that account). */
  static async ownDevice(store: Store, deviceId: number): Promise<RawPeer> {
    const a = await loadAccount(store);
    if (a === undefined) throw new Error('no account');
    return new RawPeer(a.username, deviceId, { identity: identityFromPrivateKey(fromBase64Url(a.identityPrivateKey)), stranger: true });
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

  /** A type-1 follow-up on `sessions[o.session ?? 0]` (as after the recipient answered). */
  next(text: string, o: SendOptions = {}): { envelope: Bytes; id: string } {
    const index = o.session ?? 0;
    const s = this.sessions[index];
    if (s === undefined) throw new Error('no session');
    this.sessions[index] = { ...s, pending: null };
    const id = o.id ?? newMessageId();
    const envelope = this.raw(this.content(id, text, o), { ...this.sender(o), session: index });
    return { envelope, id };
  }

  /** Arbitrary plaintext through a real session and sealed envelope. */
  raw(plaintext: Uint8Array, o: RawOptions = {}): Bytes {
    let index = o.session ?? 0;
    if (o.bundle !== undefined) {
      this.sessions.unshift(createInitiatorSession(this.identity, o.bundle));
      this.recipientIdentityKey = o.bundle.identityKey;
      index = 0;
    }
    const current = this.sessions[index];
    if (current === undefined || this.recipientIdentityKey === null) throw new Error('no session');
    const { session, type, body } = sessionEncrypt(current, plaintext);
    this.sessions[index] = session;
    const sealed = sealSender(this.recipientIdentityKey, {
      senderUsername: o.senderUsername ?? this.username,
      senderDeviceId: this.deviceId,
      type: o.sealedType ?? type,
      body,
    });
    senders.set(sealed, this.identity.signing.publicKey);
    return sealed;
  }

  /** This peer's own prekey bundle (one signed prekey, a fresh one-time prekey each call), for an initiator. */
  ownBundle(): PreKeyBundle {
    this.signedPreKey ??= generateSignedPreKey(this.identity, 1, 1);
    const [otp] = generateOneTimePreKeys(this.nextOneTimePreKeyId++, 1);
    if (otp === undefined) throw new Error('no one-time prekey');
    this.oneTimePreKeys.push(otp);
    return {
      identityKey: this.identity.signing.publicKey,
      signedPreKeyId: this.signedPreKey.id,
      signedPreKey: this.signedPreKey.keyPair.publicKey,
      signedPreKeySignature: this.signedPreKey.signature,
      oneTimePreKeyId: otp.id,
      oneTimePreKey: otp.keyPair.publicKey,
    };
  }

  /**
   * Opens and decrypts an envelope sent to this peer, the way the client does: type 1 with any kept session, type 2
   * with the session of the same base key or else a new responder session, which becomes the newest. Throws when it
   * cannot be read.
   */
  receive(envelope: Bytes): { content: MessageContent; type: 1 | 2; senderUsername: string } {
    const sealed = openSealedSender(this.identity, envelope);
    let plaintext: Bytes | undefined;
    if (sealed.type === MessageType.Normal) {
      for (const [i, s] of this.sessions.entries()) {
        try {
          const r = sessionDecrypt(s, sealed.body);
          this.sessions[i] = r.session;
          plaintext = r.plaintext;
          break;
        } catch {
          // try the next session
        }
      }
    } else if (sealed.type === MessageType.PreKey) {
      const baseKey = sealed.body.subarray(33, 65);
      const i = this.sessions.findIndex((s) => equal(s.baseKey, baseKey));
      const lookup = {
        signedPreKey: (id: number) => (this.signedPreKey?.id === id ? this.signedPreKey.keyPair : undefined),
        oneTimePreKey: (id: number) => this.oneTimePreKeys.find((k) => k.id === id)?.keyPair,
      };
      const r = decryptPreKeyMessage(this.identity, lookup, sealed.body, i === -1 ? undefined : this.sessions[i]);
      if (i === -1) {
        this.sessions.unshift(r.session);
        this.oneTimePreKeys = this.oneTimePreKeys.filter((k) => k.id !== r.usedOneTimePreKeyId);
      } else {
        this.sessions[i] = r.session;
      }
      this.recipientIdentityKey ??= r.remoteIdentityKey;
      plaintext = r.plaintext;
    }
    if (plaintext === undefined) throw new Error('unreadable');
    const content = decodeContent(plaintext);
    if (content === null) throw new Error('unsupported');
    return { content, type: sealed.type === MessageType.Normal ? 1 : 2, senderUsername: sealed.senderUsername };
  }

  private content(id: string, text: string, o: SendOptions): Uint8Array {
    return encodeContent({ id, t: o.t ?? 1, kind: 'text', body: text, ...(o.syncTo === undefined ? {} : { syncTo: o.syncTo }) });
  }

  private sender(o: SendOptions): { senderUsername?: string } {
    return o.senderUsername === undefined ? {} : { senderUsername: o.senderUsername };
  }
}
