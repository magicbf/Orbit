import { decryptBackup, encryptBackup, fromBase64Url, utf8, type Bytes } from '@orbit/crypto';
import { normalizeUsername } from '@orbit/protocol';
import type { Core } from './core';
import { OrbitError } from './errors';
import { keys, listJson, loadAccount, newContact, put, type AccountRecord, type ContactRecord } from './state';
import type { StoreOp } from './types';

// The encrypted contact backup (spec §5.4). The box is the existing one (`encryptBackup`); the plaintext is JSON.

export interface BackupContact {
  username: string;
  /** The pinned identity key, base64url. */
  identityKey: string;
  updatedAt: number;
}

export interface BackupContent {
  v: 2;
  /** The 64-byte Ed25519 secret, base64url. */
  identityPrivateKey: string;
  contacts: BackupContact[];
  ownListVersion: number;
  /**
   * The version the server stores this box under (the base version + 1). A v2 box always carries it, so a server
   * cannot pass an older box off under a newer version label. `null` only for a decoded v1 box, which has none.
   */
  seq: number | null;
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
    seen.add(username);
    contacts.push({ username, identityKey, updatedAt });
  }
  return contacts;
}

/** v1 and v2 plaintexts; anything else is `bad_response`. Never echoes the content. */
export function decodeBackup(plain: Bytes): BackupContent {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new OrbitError('bad_response');
  }
  if (!isRecord(json) || !keyOfLength(json['identityPrivateKey'], 64)) throw new OrbitError('bad_response');
  const identityPrivateKey = json['identityPrivateKey'];
  if (json['v'] === 1) return { v: 2, identityPrivateKey, contacts: [], ownListVersion: 0, seq: null };
  if (json['v'] !== 2 || !isUint(json['ownListVersion']) || !isUint(json['seq'])) throw new OrbitError('bad_response');
  const contacts = parseBackupContacts(json['contacts']);
  return { v: 2, identityPrivateKey, contacts, ownListVersion: json['ownListVersion'], seq: json['seq'] };
}

/**
 * The merge rule of spec §5.4. This device's pins win (the backup is advisory, never chosen by timestamp); a contact
 * only in the backup is added; contacts without a pinned key are left out of the result; the own-list mark is the
 * maximum. A local contact without a pin counts as absent, so the backup's pin for it is added.
 */
export function mergeBackup(
  local: { contacts: ContactRecord[]; ownListVersion: number },
  remote: BackupContent,
): { contactsToAdd: BackupContact[]; content: BackupContent } {
  const byName = new Map<string, BackupContact>();
  for (const c of local.contacts) {
    if (c.identityKey !== null) byName.set(c.username, { username: c.username, identityKey: c.identityKey, updatedAt: c.updatedAt ?? 0 });
  }
  const contactsToAdd: BackupContact[] = [];
  for (const c of remote.contacts) {
    if (byName.has(c.username)) continue;
    byName.set(c.username, c);
    contactsToAdd.push(c);
  }
  const contacts = [...byName.values()].sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0));
  return {
    contactsToAdd,
    content: {
      v: 2,
      identityPrivateKey: remote.identityPrivateKey,
      contacts,
      ownListVersion: Math.max(local.ownListVersion, remote.ownListVersion),
      seq: remote.seq,
    },
  };
}

/** Contact records that are `trusted` under the pinned keys of a backup. */
export function restoredContacts(content: BackupContent, now: number): ContactRecord[] {
  return content.contacts.map((c) => ({ ...newContact(c.username), identityKey: c.identityKey, state: 'trusted', updatedAt: now }));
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
    { contacts: stored.filter((c) => c.username !== account.username), ownListVersion: account.ownListVersion ?? 0 },
    remote,
  );
  content.identityPrivateKey = account.identityPrivateKey;
  content.seq = seq;

  const raiseMark = content.ownListVersion > (account.ownListVersion ?? 0);
  if (contactsToAdd.length > 0 || raiseMark) {
    const now = core.clock.now();
    const ops: StoreOp[] = [];
    // A higher own-list mark in the backup is kept in the same batch as the contacts that came with it.
    if (raiseMark) ops.push(put(keys.account, { ...account, ownListVersion: content.ownListVersion } satisfies AccountRecord));
    for (const c of restoredContacts({ ...content, contacts: contactsToAdd }, now)) {
      const existing = stored.find((s) => s.username === c.username);
      // A record that only lacked a pin keeps its counters and history.
      ops.push(put(keys.contact(c.username), existing === undefined ? c : { ...existing, identityKey: c.identityKey, state: 'trusted', changedKey: null, updatedAt: now }));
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
