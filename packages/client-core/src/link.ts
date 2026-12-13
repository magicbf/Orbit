import {
  formatLinkCode,
  fromBase64Url,
  generateLinkCode,
  identityFromPrivateKey,
  linkRequestMac,
  openLinkBundle,
  toBase64Url,
  utf8,
  x25519KeyPair,
  type KeyPair,
} from '@orbit/crypto';
import { completeSetup, verifiedList } from './account';
import { parseBackupContacts, type BackupContact } from './backup';
import type { Core } from './core';
import { OrbitError } from './errors';
import { storeRestoredAccount } from './recovery';
import { keys, readJson, type AwaitingIdentityRecord } from './state';

// The new-device side of linking (spec: linking). The link code and the link private key live in memory only, in
// one `LinkSession` per client: never in the store, never in an error.

interface Pending {
  code: string;
  keyPair: KeyPair;
}

export interface LinkPayload {
  username: string;
  identityPrivateKey: string;
  backupKey: string | null;
  ownListVersion: number;
  /** The approver's backup version mark. */
  backupVersion: number;
  contacts: BackupContact[];
  /** The account's profile key, when the approver has registered one: a new device must not replace it. */
  profileKey?: string;
  /** The account's privacy switches; absent reads as both on. */
  settings?: { readReceipts: boolean; typing: boolean };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function keyOfLength(v: unknown, length: number): v is string {
  if (typeof v !== 'string') return false;
  try {
    return fromBase64Url(v).length === length;
  } catch {
    return false;
  }
}

/** The link payload; anything else is `bad_response`. Never echoes the content. */
function decodePayload(plain: Uint8Array): LinkPayload {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new OrbitError('bad_response');
  }
  if (!isRecord(json) || json['v'] !== 1) throw new OrbitError('bad_response');
  const { username, identityPrivateKey, backupKey, ownListVersion, backupVersion } = json;
  if (typeof username !== 'string' || !keyOfLength(identityPrivateKey, 64)) throw new OrbitError('bad_response');
  if (backupKey !== null && !keyOfLength(backupKey, 32)) throw new OrbitError('bad_response');
  if (typeof ownListVersion !== 'number' || !Number.isSafeInteger(ownListVersion) || ownListVersion < 0) {
    throw new OrbitError('bad_response');
  }
  if (typeof backupVersion !== 'number' || !Number.isSafeInteger(backupVersion) || backupVersion < 0) {
    throw new OrbitError('bad_response');
  }
  const contacts = parseBackupContacts(json['contacts']);
  const profileKey = json['profileKey'];
  if (profileKey !== undefined && !keyOfLength(profileKey, 32)) throw new OrbitError('bad_response');
  const settings = json['settings'];
  if (settings !== undefined && (!isRecord(settings) || typeof settings['readReceipts'] !== 'boolean' || typeof settings['typing'] !== 'boolean')) {
    throw new OrbitError('bad_response');
  }
  return {
    username,
    identityPrivateKey,
    backupKey,
    ownListVersion,
    backupVersion,
    contacts,
    ...(profileKey === undefined ? {} : { profileKey }),
    ...(isRecord(settings) ? { settings: { readReceipts: settings['readReceipts'] as boolean, typing: settings['typing'] as boolean } } : {}),
  };
}

/** The link payload as the new device decodes it (`decodePayload` is its inverse). */
export function encodePayload(p: LinkPayload): Uint8Array {
  return utf8(JSON.stringify({ v: 1, ...p }));
}

export class LinkSession {
  private pending: Pending | null = null;

  /** Forgets the key pair and the code. */
  cancel(): void {
    this.pending = null;
  }

  /** Inside the queue. Replaces any earlier request of this session. */
  async request(core: Core): Promise<{ code: string }> {
    const awaiting = await this.awaiting(core);
    const code = generateLinkCode();
    const keyPair = x25519KeyPair();
    await core.api.postLinkRequest({
      publicKey: toBase64Url(keyPair.publicKey),
      mac: toBase64Url(linkRequestMac(code, awaiting.username, awaiting.deviceId, keyPair.publicKey)),
    });
    // Only once the server holds the new request: the older code and key are forgotten from here on.
    this.pending = { code, keyPair };
    return { code: formatLinkCode(code) };
  }

  /** Inside the queue. */
  async poll(core: Core): Promise<'waiting' | 'linked'> {
    const awaiting = await this.awaiting(core);
    const pending = this.pending;
    if (pending === null) throw new OrbitError('invalid_state');
    const box = await core.api.linkBundle();
    if (box === null) return 'waiting';
    // A request replaced or cancelled while the call was out: its answer is not ours any more.
    if (this.pending !== pending) throw new OrbitError('invalid_state');

    let payload: LinkPayload;
    try {
      payload = decodePayload(openLinkBundle(pending.keyPair, pending.code, box));
    } catch {
      throw new OrbitError('bad_response');
    }
    if (payload.username !== awaiting.username || payload.contacts.some((c) => c.username === awaiting.username)) {
      throw new OrbitError('bad_response');
    }
    let identity;
    try {
      identity = identityFromPrivateKey(fromBase64Url(payload.identityPrivateKey));
    } catch {
      throw new OrbitError('bad_response');
    }
    const res = await core.api.devices();
    if (res.deviceList === null) throw new OrbitError('bad_response');
    const list = verifiedList(awaiting.username, identity, res, payload.ownListVersion);

    // A cancel (or a newer request) during the `devices` call: nothing is written.
    if (this.pending !== pending) throw new OrbitError('invalid_state');

    await storeRestoredAccount(core, awaiting, {
      identityPrivateKey: payload.identityPrivateKey,
      backupKey: payload.backupKey,
      backupVersion: payload.backupVersion,
      ownListVersion: list.version,
      contacts: payload.contacts,
      ...(payload.profileKey === undefined ? {} : { profileKey: payload.profileKey, profileKeyRegistered: true }),
      ...(payload.settings === undefined ? {} : { settings: payload.settings }),
    });
    this.pending = null;
    // Publishes the list that adds this device; a failure here is resumed by `start()`.
    await completeSetup(core);
    return 'linked';
  }

  private async awaiting(core: Core): Promise<AwaitingIdentityRecord> {
    const awaiting = await readJson<AwaitingIdentityRecord>(core.store, keys.awaitingIdentity);
    if (awaiting === undefined || (await core.store.get(keys.account)) !== undefined) throw new OrbitError('invalid_state');
    return awaiting;
  }
}
