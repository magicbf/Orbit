import { decryptBackup, encryptBackup, fromBase64Url, utf8, type Bytes } from '@orbit/crypto';
import { normalizeUsername } from '@orbit/protocol';
import type { Core } from './core';
import { OrbitError } from './errors';
import { keys, listJson, loadAccount, newContact, put, type AccountRecord, type ContactRecord } from './state';
import type { StoreOp } from './types';

// The encrypted contact backup (spec §5.4, §6.10). The box is the existing one (`encryptBackup`); the plaintext is JSON.
// Requests are never in it.

export interface BackupContact {
  username: string;
  /** The pinned identity key, base64url. */
  identityKey: string;
  updatedAt: number;
  /** v3. Absent (v1, v2) reads as `trusted`. A `blocked` contact carries nothing but its pin. */
  state?: 'trusted' | 'blocked';
  /** v3. The contact's key was verified by comparing safety codes; `verifiedKey` says which key. */
  verified?: boolean;
  /** v3. The verified key; the verification counts only while it is the pin. */
  verifiedKey?: string;
  /** v3. The contact's profile key, base64url. */
  profileKey?: string;
}

export interface BackupContent {
  v: 4;
  /** The 64-byte Ed25519 secret, base64url. */
  identityPrivateKey: string;
  contacts: BackupContact[];
  ownListVersion: number;
  /**
   * The version the server stores this box under (the base version + 1). A v2 box always carries it, so a server
   * cannot pass an older box off under a newer version label. `null` only for a decoded v1 box, which has none.
   */
  seq: number | null;
  /** v3. This account's own profile key, base64url; absent while a key rotation is pending or no key exists. */
  profileKey?: string;
  /** v4. The privacy switches; absent (v1 to v3) reads as both on. */
  settings?: { readReceipts: boolean; typing: boolean };
}

/** Attempts of one upload when the server's copy moves under it (the first included). */
const UPLOAD_ATTEMPTS = 3;

export function encodeBackup(c: BackupContent): Bytes {
  if (c.seq === null) throw new OrbitError('invalid_state');
  return utf8(JSON.stringify(c));
}

/**
 * A backup read from the server under `version` against this device's mark (null: none yet). A v2 box must carry
 * exactly the version the server labels it with, and not one below the mark; a v1 box has no seq and is accepted once.
 * Anything else is `bad_response`.
 */
export function checkBackupSeq(content: BackupContent, version: number, mark: number | null): void {
  if (content.seq === null) return;
  if (content.seq !== version || (mark !== null && content.seq < mark)) throw new OrbitError('bad_response');
}

function isUint(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function keyOfLength(v: unknown, length: number): v is string {
  if (typeof v !== 'string') return false;
  try {
    return fromBase64Url(v).length === length;
  } catch {
    return false;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A list of pinned contacts as a backup or a link payload carries it; anything malformed is `bad_response`. */
export function parseBackupContacts(list: unknown): BackupContact[] {
  if (!Array.isArray(list)) throw new OrbitError('bad_response');
  const seen = new Set<string>();
  const contacts: BackupContact[] = [];
  for (const c of list as unknown[]) {
    if (!isRecord(c)) throw new OrbitError('bad_response');
    const { username, identityKey, updatedAt } = c;
    if (typeof username !== 'string' || normalizeUsername(username) !== username || seen.has(username)) throw new OrbitError('bad_response');
    if (!keyOfLength(identityKey, 32) || !isUint(updatedAt)) throw new OrbitError('bad_response');
    const { state, verified, verifiedKey, profileKey } = c;
    if (state !== undefined && state !== 'trusted' && state !== 'blocked') throw new OrbitError('bad_response');
    if (verified !== undefined && typeof verified !== 'boolean') throw new OrbitError('bad_response');
    if (verifiedKey !== undefined && !keyOfLength(verifiedKey, 32)) throw new OrbitError('bad_response');
    if (verified === true && verifiedKey === undefined) throw new OrbitError('bad_response');
    if (profileKey !== undefined && !keyOfLength(profileKey, 32)) throw new OrbitError('bad_response');
    seen.add(username);
    contacts.push({
      username,
      identityKey,
      updatedAt,
      ...(state === undefined ? {} : { state }),
      ...(verified === undefined ? {} : { verified }),
      ...(verifiedKey === undefined ? {} : { verifiedKey }),
      ...(profileKey === undefined ? {} : { profileKey }),
    });
  }
  return contacts;
}

/**
 * What of a stored contact the backup (and a link payload) carries: `null` for a request or a name with no pin. A
 * blocked contact is its pin and nothing else. A `changed` contact is its old pin as `trusted` (the backup never
 * follows a key that was not accepted). The verification goes only while the verified key is the pin.
 */
export function backupContactOf(c: ContactRecord): BackupContact | null {
  if (c.identityKey === null || c.state === 'request') return null;
  const base = { username: c.username, identityKey: c.identityKey, updatedAt: c.updatedAt ?? 0 };
  if (c.state === 'blocked') return { ...base, state: 'blocked' };
  // `trusted` is the default and is not written.
  return {
    ...base,
    ...(c.verified === true && c.verifiedKey === c.identityKey ? { verified: true, verifiedKey: c.verifiedKey } : {}),
    ...(c.profileKey === undefined ? {} : { profileKey: c.profileKey }),
  };
}

/** Whether a change of a contact record changes what the backup carries of it. */
export function backupChanges(before: ContactRecord | undefined, after: ContactRecord | undefined): boolean {
  const project = (c: ContactRecord | undefined): string => JSON.stringify(c === undefined ? null : backupContactOf(c));
  return project(before) !== project(after);
}

/** v1 to v4 plaintexts (older ones with the newer fields absent); anything else is `bad_response`. Never echoes the content. */
export function decodeBackup(plain: Bytes): BackupContent {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new OrbitError('bad_response');
  }
  if (!isRecord(json) || !keyOfLength(json['identityPrivateKey'], 64)) throw new OrbitError('bad_response');
  const identityPrivateKey = json['identityPrivateKey'];
  if (json['v'] === 1) return { v: 4, identityPrivateKey, contacts: [], ownListVersion: 0, seq: null };
  if ((json['v'] !== 2 && json['v'] !== 3 && json['v'] !== 4) || !isUint(json['ownListVersion']) || !isUint(json['seq'])) throw new OrbitError('bad_response');
  const contacts = parseBackupContacts(json['contacts']);
  const content: BackupContent = { v: 4, identityPrivateKey, contacts, ownListVersion: json['ownListVersion'], seq: json['seq'] };
  if (json['v'] !== 2 && json['profileKey'] !== undefined) {
    if (!keyOfLength(json['profileKey'], 32)) throw new OrbitError('bad_response');
    content.profileKey = json['profileKey'];
  }
  const settings = json['settings'];
  if (json['v'] === 4 && settings !== undefined) {
    if (!isRecord(settings) || typeof settings['readReceipts'] !== 'boolean' || typeof settings['typing'] !== 'boolean') throw new OrbitError('bad_response');
    content.settings = { readReceipts: settings['readReceipts'], typing: settings['typing'] };
  }
  return content;
}

/**
 * The merge rule of spec §5.4 and §6.10. This device's records win (the backup is advisory, never chosen by
 * timestamp), state, verification and profile key included; a contact only in the backup is added; contacts without a
 * pinned key are left out of the result; the own-list mark is the maximum. A local contact without a pin, or only a
 * request, counts as absent, so the backup's entry for it is added, except a blocked one when `carryBlocked` is false
 * (the upload of a running device: an unblock is a local deletion). The own profile key is this device's, else the
 * backup's.
 */
export function mergeBackup(
  local: { contacts: ContactRecord[]; ownListVersion: number; profileKey?: string; settings?: { readReceipts: boolean; typing: boolean } },
  remote: BackupContent,
  o: { carryBlocked: boolean } = { carryBlocked: true },
): { contactsToAdd: BackupContact[]; content: BackupContent } {
  const byName = new Map<string, BackupContact>();
  for (const c of local.contacts) {
    const entry = backupContactOf(c);
    if (entry !== null) byName.set(c.username, entry);
  }
  const contactsToAdd: BackupContact[] = [];
  for (const c of remote.contacts) {
    if (byName.has(c.username)) continue;
    // A name this device does not hold as blocked is not blocked here: an unblock must not come back with the next
    // upload. Blocks reach the other devices as `contact_state`; a restore (`carryBlocked`) takes them from the backup.
    if (c.state === 'blocked' && !o.carryBlocked) continue;
    byName.set(c.username, c);
    contactsToAdd.push(c);
  }
  const contacts = [...byName.values()].sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0));
  const profileKey = local.profileKey ?? remote.profileKey;
  const settings = local.settings ?? remote.settings;
  return {
    contactsToAdd,
    content: {
      v: 4,
      identityPrivateKey: remote.identityPrivateKey,
      contacts,
      ownListVersion: Math.max(local.ownListVersion, remote.ownListVersion),
      seq: remote.seq,
      ...(profileKey === undefined ? {} : { profileKey }),
      ...(settings === undefined ? {} : { settings }),
    },
  };
}

/**
 * Contact records of a backup: `trusted` or `blocked` under the pinned keys. A blocked contact is its pin only; the
 * verification is kept only when `verifiedKey` is the pin. With `profileKeySent`, trusted contacts count as holding our
 * profile key already (the backup carried it: they got it from the device that made the backup).
 */
export function restoredContacts(content: BackupContent, now: number, o: { profileKeySent?: boolean } = {}): ContactRecord[] {
  return content.contacts.map((c) => {
    const base: ContactRecord = { ...newContact(c.username), identityKey: c.identityKey, state: c.state === 'blocked' ? 'blocked' : 'trusted', updatedAt: now };
    if (c.state === 'blocked') return base;
    return {
      ...base,
      ...(c.profileKey === undefined ? {} : { profileKey: c.profileKey }),
      ...(c.verified === true && c.verifiedKey === c.identityKey ? { verified: true, verifiedKey: c.verifiedKey } : {}),
      ...(o.profileKeySent === true ? { profileKeySent: true } : {}),
    };
  });
}

/**
 * The record to store for a contact the backup restores (`restored`, from `restoredContacts`) over what this device
 * holds for the name (`existing`, if anything), or `null` to leave the stored record alone. A record that only lacked a
 * pin keeps its counters and history. A request under another key, or one the backup holds as blocked, stays: the
 * user decides it (a request is checked against the server first); a request for the same key becomes the backup's
 * decision.
 */
export function restoredOver(existing: ContactRecord | undefined, restored: ContactRecord): ContactRecord | null {
  if (existing === undefined) return restored;
  if (existing.state === 'request' && (existing.identityKey !== restored.identityKey || restored.state === 'blocked')) return null;
  const { requestCount: _count, ...rest } = existing;
  return {
    ...rest,
    identityKey: restored.identityKey,
    state: restored.state,
    changedKey: null,
    updatedAt: restored.updatedAt ?? 0,
    ...(restored.profileKey === undefined ? {} : { profileKey: restored.profileKey }),
    ...(restored.verified === true ? { verified: true, verifiedKey: restored.verifiedKey as string } : {}),
    ...(restored.profileKeySent === true ? { profileKeySent: true } : {}),
  };
}

/**
 * Marks the backup as pending: returns the ops (empty when this device has no backup key or is marked already) and
 * schedules the debounced upload while the client runs. Call it when a pin or the own-list mark changes, and include
 * the ops in the batch that makes the change.
 */
export async function backupDirtyOps(core: Core): Promise<StoreOp[]> {
  const account = await loadAccount(core.store);
  if (account === undefined || account.backupKey === undefined) return [];
  core.backupChanged?.();
  return account.backupDirty === true ? [] : [put(keys.account, { ...account, backupDirty: true } satisfies AccountRecord)];
}

/**
 * `account` marked as having a backup pending (and the debounced upload scheduled), for a batch that writes the account
 * itself; `backupDirtyOps` would load and write the stored record over it. Unchanged when there is no backup key.
 */
export function withBackupDirty(core: Core, account: AccountRecord): AccountRecord {
  if (account.backupKey === undefined) return account;
  core.backupChanged?.();
  return account.backupDirty === true ? account : { ...account, backupDirty: true };
}

function storedBackupKey(account: AccountRecord): Bytes {
  try {
    const key = fromBase64Url(account.backupKey as string);
    if (key.length !== 32) throw new OrbitError('invalid_state');
    return key;
  } catch {
    throw new OrbitError('invalid_state');
  }
}

/**
 * Inside `core.queue`. Merges `remote` with this device's pinned contacts (its pins win) and stores the contacts that
 * only `remote` held, raising the own-list mark to the backup's when that is higher; returns the content to upload,
 * carrying this account's identity key and `seq` (the version the server will store it under).
 */
export async function mergeWithLocal(core: Core, account: AccountRecord, remote: BackupContent, seq: number): Promise<BackupContent> {
  const stored = (await listJson<ContactRecord>(core.store, keys.contactPrefix)).map((e) => e.value);
  const { contactsToAdd, content } = mergeBackup(
    {
      contacts: stored.filter((c) => c.username !== account.username),
      ownListVersion: account.ownListVersion ?? 0,
      // A key whose rotation is not finished is not handed on: a device restored with it would not be known to anyone.
      ...(account.profileKey === undefined || account.rotationPending === true ? {} : { profileKey: account.profileKey }),
      ...(account.settings === undefined ? {} : { settings: account.settings }),
    },
    remote,
    { carryBlocked: false },
  );
  if (account.rotationPending === true) delete content.profileKey;
  content.identityPrivateKey = account.identityPrivateKey;
  content.seq = seq;

  const raiseMark = content.ownListVersion > (account.ownListVersion ?? 0);
  if (contactsToAdd.length > 0 || raiseMark) {
    const now = core.clock.now();
    const ops: StoreOp[] = [];
    // A higher own-list mark in the backup is kept in the same batch as the contacts that came with it.
    if (raiseMark) ops.push(put(keys.account, { ...account, ownListVersion: content.ownListVersion } satisfies AccountRecord));
    for (const c of restoredContacts({ ...content, contacts: contactsToAdd }, now)) {
      const record = restoredOver(stored.find((s) => s.username === c.username), c);
      if (record !== null) ops.push(put(keys.contact(c.username), record));
    }
    await core.store.batch(ops);
  }
  return content;
}

/**
 * Inside `core.queue`. Reads the server's backup, merges it with this device's contacts, adds what only the backup
 * held, and uploads the result with the version read as base. `version_conflict` re-reads and retries (3 attempts in
 * all). A box that does not open under the stored key is `key_outdated`: nothing is uploaded, the backup stays
 * dirty and the account records `backupKeyOutdated`. Without a backup key nothing happens (`off`).
 */
export async function uploadBackup(core: Core): Promise<'uploaded' | 'off' | 'key_outdated'> {
  for (let attempt = 1; ; attempt++) {
    const account = await loadAccount(core.store);
    if (account === undefined || account.backupKey === undefined) return 'off';
    const key = storedBackupKey(account);
    const got = await core.api.getBackup();
    // A server must not replay an older backup.
    if (got.version < account.backupVersion) throw new OrbitError('bad_response');
    const mark = Math.max(account.backupVersion, got.version);

    let remote: BackupContent;
    try {
      remote = decodeBackup(decryptBackup(key, got.backup));
    } catch (e) {
      if (e instanceof OrbitError) throw e;
      await core.store.batch([
        put(keys.account, { ...account, backupVersion: mark, backupDirty: true, backupKeyOutdated: true } satisfies AccountRecord),
      ]);
      return 'key_outdated';
    }

    checkBackupSeq(remote, got.version, account.backupVersion);
    const content = await mergeWithLocal(core, account, remote, got.version + 1);

    let version: number;
    try {
      version = await core.api.putBackup(encryptBackup(key, encodeBackup(content)), got.version);
    } catch (e) {
      if (e instanceof OrbitError && e.code === 'version_conflict' && attempt < UPLOAD_ATTEMPTS) continue;
      throw e;
    }
    const latest = (await loadAccount(core.store)) as AccountRecord;
    const { backupKeyOutdated: _cleared, ...rest } = latest;
    await core.store.batch([put(keys.account, { ...rest, backupVersion: Math.max(latest.backupVersion, version), backupDirty: false } satisfies AccountRecord)]);
    return 'uploaded';
  }
}
