import { decryptBackup, deriveRecoveryKeys, fromBase64Url, identityFromPrivateKey, toBase64Url, type Bytes } from '@orbit/crypto';
import { completeSetup, verifiedList } from './account';
import { decodeBackup, restoredContacts, type BackupContact } from './backup';
import type { Core } from './core';
import { OrbitError } from './errors';
import { generateDeviceKeys } from './prekeys';
import { del, keys, loadAccount, put, readJson, requireSignedIn, type AccountRecord, type AwaitingIdentityRecord } from './state';

// Recovery R1 (spec: recovery) and turning the backup on. The recovery code and the backup key are never stored, logged
// or put into an error, except `backupKey` on the account record.

/** The backup key a recovery code derives; a malformed code is `invalid_recovery_code`. */
function backupKeyOf(recoveryCode: string): Bytes {
  try {
    return deriveRecoveryKeys(recoveryCode).backupKey;
  } catch {
    throw new OrbitError('invalid_recovery_code');
  }
}

/**
 * Stores an account that finished its identity in the awaiting state, as `link.poll()` and `restore` both do: the
 * account record (`setup: 'keys'`) with the awaiting device id and token, a fresh signed prekey with one-time prekeys,
 * the restored contacts, and the awaiting record deleted, all in one batch. Then publishes the list that adds this
 * device (`completeSetup`; a failure there is resumed by `start()`). Every check has passed before this is called.
 */
export async function storeRestoredAccount(
  core: Core,
  awaiting: AwaitingIdentityRecord,
  r: { identityPrivateKey: string; backupKey: string | null; backupVersion: number; ownListVersion: number; contacts: BackupContact[] },
): Promise<void> {
  const identity = identityFromPrivateKey(fromBase64Url(r.identityPrivateKey));
  const now = core.clock.now();
  const gen = generateDeviceKeys(identity, 1, 1, now);
  const account: AccountRecord = {
    v: 1,
    username: awaiting.username,
    identityPrivateKey: r.identityPrivateKey,
    deviceId: awaiting.deviceId,
    token: awaiting.token,
    setup: 'keys',
    nextSignedPreKeyId: gen.nextSignedPreKeyId,
    nextOneTimePreKeyId: gen.nextOneTimePreKeyId,
    leftoverDeviceId: null,
    backupVersion: r.backupVersion,
    ownListVersion: r.ownListVersion,
    ...(r.backupKey === null ? {} : { backupKey: r.backupKey }),
  };
  await core.store.batch([
    put(keys.account, account),
    put(keys.signedPreKey(gen.signed.id), gen.signed),
    ...gen.otps.map((k) => put(keys.oneTimePreKey(k.id), k)),
    ...restoredContacts({ v: 2, identityPrivateKey: r.identityPrivateKey, contacts: r.contacts, ownListVersion: r.ownListVersion }, now).map((c) =>
      put(keys.contact(c.username), c),
    ),
    del(keys.awaitingIdentity),
  ]);
}

/** Inside the queue. Awaiting state only. */
export async function restore(core: Core, a: { recoveryCode: string }): Promise<void> {
  const backupKey = backupKeyOf(a.recoveryCode);
  const awaiting = await readJson<AwaitingIdentityRecord>(core.store, keys.awaitingIdentity);
  if (awaiting === undefined || (await core.store.get(keys.account)) !== undefined) throw new OrbitError('invalid_state');

  const got = await core.api.getBackup();
  let plain: Bytes;
  try {
    plain = decryptBackup(backupKey, got.backup);
  } catch {
    throw new OrbitError('invalid_recovery_code');
  }
  const content = decodeBackup(plain);
  if (content.contacts.some((c) => c.username === awaiting.username)) throw new OrbitError('bad_response');
  let identity;
  try {
    identity = identityFromPrivateKey(fromBase64Url(content.identityPrivateKey));
  } catch {
    throw new OrbitError('bad_response');
  }
  const res = await core.api.devices();
  if (res.deviceList === null) throw new OrbitError('bad_response');
  const list = verifiedList(awaiting.username, identity, res, content.ownListVersion);

  await storeRestoredAccount(core, awaiting, {
    identityPrivateKey: content.identityPrivateKey,
    backupKey: toBase64Url(backupKey),
    backupVersion: got.version,
    ownListVersion: list.version,
    contacts: content.contacts,
  });
  await completeSetup(core);
}

/** Inside the queue. Signed in only: checks the code against the current backup, then keeps its key and marks dirty. */
export async function enableBackup(core: Core, a: { recoveryCode: string }): Promise<void> {
  await requireSignedIn(core.store);
  const backupKey = backupKeyOf(a.recoveryCode);
  const got = await core.api.getBackup();
  try {
    decodeBackup(decryptBackup(backupKey, got.backup));
  } catch (e) {
    if (e instanceof OrbitError && e.code === 'bad_response') throw e;
    throw new OrbitError('invalid_recovery_code');
  }
  const latest = await requireSignedIn(core.store);
  const { backupKeyOutdated: _cleared, ...rest } = latest;
  await core.store.batch([
    put(keys.account, {
      ...rest,
      backupKey: toBase64Url(backupKey),
      backupVersion: Math.max(latest.backupVersion, got.version),
      backupDirty: true,
    } satisfies AccountRecord),
  ]);
  core.backupChanged?.();
}

export async function backupState(core: Core): Promise<{ state: 'on' } | { state: 'off'; reason: 'no_key' | 'key_outdated' }> {
  const account = await loadAccount(core.store);
  if (account === undefined) throw new OrbitError('not_signed_in');
  if (account.backupKey === undefined) return { state: 'off', reason: 'no_key' };
  if (account.backupKeyOutdated === true) return { state: 'off', reason: 'key_outdated' };
  return { state: 'on' };
}
