import {
  decryptBackup,
  generateRecoveryCode,
  derivePasswordAuthKey,
  deriveRecoveryKeys,
  encryptBackup,
  fromBase64Url,
  identityFromPrivateKey,
  randomBytes,
  signDeviceList,
  toBase64Url,
  type Bytes,
} from '@orbit/crypto';
import { LIMITS, normalizeUsername } from '@orbit/protocol';
import { authKeyFor, completeSetup, verifiedList } from './account';
import { backupKeyEntryOp } from './outbox';
import { checkBackupSeq, decodeBackup, encodeBackup, mergeBackup, mergeWithLocal, restoredContacts, restoredOver, type BackupContact, type BackupContent } from './backup';
import type { Core } from './core';
import { OrbitError } from './errors';
import { generateDeviceKeys } from './prekeys';
import {
  del,
  keys,
  listJson,
  loadAccount,
  put,
  readJson,
  requireSignedIn,
  type AccountRecord,
  type AwaitingIdentityRecord,
  type ContactRecord,
} from './state';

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
  r: {
    identityPrivateKey: string;
    backupKey: string | null;
    backupVersion: number;
    ownListVersion: number;
    contacts: BackupContact[];
    /**
     * The account's profile key. From a link payload it is registered (`profileKeyRegistered`): kept as it is, neither
     * registered again nor shared again. From a backup it is not: this account's token was reset or never registered
     * for this store, so `start()` registers it, but the contacts already hold it, so it is not shared again.
     */
    profileKey?: string;
    profileKeyRegistered?: boolean;
    settings?: { readReceipts: boolean; typing: boolean };
  },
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
    // A restored account has no delivery token on the server (spec 6.1): the next start registers one. A linked device
    // is handed the registered key, so that it never replaces the account's single token.
    deliveryTokenRegistered: r.profileKey !== undefined && r.profileKeyRegistered === true,
    ...(r.profileKey === undefined ? {} : { profileKey: r.profileKey, profileKeyShared: true }),
    ...(r.settings === undefined ? {} : { settings: r.settings }),
  };
  await core.store.batch([
    put(keys.account, account),
    put(keys.signedPreKey(gen.signed.id), gen.signed),
    ...gen.otps.map((k) => put(keys.oneTimePreKey(k.id), k)),
    ...restoredContacts({ v: 4, identityPrivateKey: r.identityPrivateKey, contacts: r.contacts, ownListVersion: r.ownListVersion, seq: null }, now, { profileKeySent: r.profileKey !== undefined }).map((c) =>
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
  checkBackupSeq(content, got.version, null);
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
    ...(content.profileKey === undefined ? {} : { profileKey: content.profileKey, profileKeyRegistered: false }),
    ...(content.settings === undefined ? {} : { settings: content.settings }),
  });
  await completeSetup(core);
}

/** Inside the queue. Signed in only: checks the code against the current backup, then keeps its key and marks dirty. */
export async function enableBackup(core: Core, a: { recoveryCode: string }): Promise<void> {
  const first = await requireSignedIn(core.store);
  const backupKey = backupKeyOf(a.recoveryCode);
  const got = await core.api.getBackup();
  // A server must not replay an older backup.
  if (got.version < first.backupVersion) throw new OrbitError('bad_response');
  let remote: BackupContent;
  try {
    remote = decodeBackup(decryptBackup(backupKey, got.backup));
  } catch (e) {
    if (e instanceof OrbitError && e.code === 'bad_response') throw e;
    throw new OrbitError('invalid_recovery_code');
  }
  checkBackupSeq(remote, got.version, first.backupVersion);
  const latest = await requireSignedIn(core.store);
  const { backupKeyOutdated: _cleared, ...rest } = latest;
  await core.store.batch([
    put(keys.account, {
      ...rest,
      backupKey: toBase64Url(backupKey),
      backupVersion: Math.max(latest.backupVersion, got.version),
      ownListVersion: Math.max(latest.ownListVersion ?? 0, remote.ownListVersion),
      backupDirty: true,
    } satisfies AccountRecord),
  ]);
  core.backupChanged?.();
}

/** Attempts of `newRecoveryCode` when the server's backup moves under it (the first included). */
const NEW_CODE_ATTEMPTS = 3;

/**
 * Inside the queue. Signed in only. Replaces the recovery code: the backup is merged with this device's contacts
 * (the current one is opened with the stored key when there is one, else this device's state alone is the base) and
 * re-keyed under the new code, which the server takes together with the new recovery verifier. The new key is stored
 * with a `backup_key` outbox entry for the own other devices in the same batch. The code is returned once, never kept.
 * The caller wakes the outbox. A wrong password is `invalid_credentials`.
 *
 * When the stored backup key no longer opens the server's backup (`key_outdated`), the new backup is built from this
 * device's contacts alone: contacts held only in the old server copy are lost. Other own devices merge theirs back
 * once they receive the new key.
 */
export async function newRecoveryCode(core: Core, a: { password: string }): Promise<{ recoveryCode: string }> {
  const first = await requireSignedIn(core.store);
  if (typeof a.password !== 'string' || a.password.length === 0) throw new OrbitError('invalid_request');
  const currentAuthKey = authKeyFor(a.password, await core.api.salt(first.username));

  for (let attempt = 1; ; attempt++) {
    const account = await requireSignedIn(core.store);
    const got = await core.api.getBackup();
    // A server must not replay an older backup.
    if (got.version < account.backupVersion) throw new OrbitError('bad_response');

    let remote: BackupContent = { v: 4, identityPrivateKey: account.identityPrivateKey, contacts: [], ownListVersion: 0, seq: null };
    if (account.backupKey !== undefined) {
      try {
        remote = decodeBackup(decryptBackup(fromBase64Url(account.backupKey), got.backup));
      } catch (e) {
        // A bad plaintext is the server's fault; a box that does not open (an outdated key) leaves this device's state.
        if (e instanceof OrbitError) throw e;
      }
      checkBackupSeq(remote, got.version, account.backupVersion);
    }
    const content = await mergeWithLocal(core, account, remote, got.version + 1);

    const recoveryCode = generateRecoveryCode();
    const next = deriveRecoveryKeys(recoveryCode);
    let version: number;
    try {
      version = await core.api.putRecovery({
        currentAuthKey,
        newRecoveryAuthKey: toBase64Url(next.recoveryAuthKey),
        backup: toBase64Url(encryptBackup(next.backupKey, encodeBackup(content))),
        baseVersion: got.version,
      });
    } catch (e) {
      if (e instanceof OrbitError && e.code === 'version_conflict' && attempt < NEW_CODE_ATTEMPTS) continue;
      throw e;
    }
    const latest = await requireSignedIn(core.store);
    const { backupKeyOutdated: _cleared, ...rest } = latest;
    const updated: AccountRecord = {
      ...rest,
      backupKey: toBase64Url(next.backupKey),
      backupVersion: Math.max(latest.backupVersion, version),
      backupDirty: false,
    };
    await core.store.batch([put(keys.account, updated), backupKeyEntryOp(core, updated)]);
    return { recoveryCode };
  }
}

/** `on`, or `off` because this device has no backup key or the stored one no longer opens the backup. */
export async function backupState(core: Core): Promise<{ state: 'on' } | { state: 'off'; reason: 'no_key' | 'key_outdated' }> {
  const account = await loadAccount(core.store);
  if (account === undefined) throw new OrbitError('not_signed_in');
  if (account.backupKey === undefined) return { state: 'off', reason: 'no_key' };
  if (account.backupKeyOutdated === true) return { state: 'off', reason: 'key_outdated' };
  return { state: 'on' };
}

/**
 * Inside the queue. Like `backupState`, but asks the server: reads the backup and tries the stored key on it, then sets
 * or clears `backupKeyOutdated` to match (a replayed older backup is `bad_response`). Any other failure (offline, a
 * server error) falls back to the stored state.
 */
export async function checkBackup(core: Core): Promise<{ state: 'on' } | { state: 'off'; reason: 'no_key' | 'key_outdated' }> {
  const account = await loadAccount(core.store);
  if (account === undefined) throw new OrbitError('not_signed_in');
  if (account.backupKey === undefined || account.token === null) return backupState(core);
  let got;
  try {
    got = await core.api.getBackup();
  } catch (e) {
    if (e instanceof OrbitError && e.code === 'bad_response') throw e;
    return backupState(core);
  }
  if (got.version < account.backupVersion) throw new OrbitError('bad_response');
  let outdated = false;
  try {
    const remote = decodeBackup(decryptBackup(fromBase64Url(account.backupKey), got.backup));
    checkBackupSeq(remote, got.version, account.backupVersion);
  } catch (e) {
    if (e instanceof OrbitError) throw e;
    outdated = true;
  }
  if (outdated !== (account.backupKeyOutdated === true)) {
    const latest = (await loadAccount(core.store)) as AccountRecord;
    const { backupKeyOutdated: _cleared, ...rest } = latest;
    await core.store.batch([put(keys.account, outdated ? { ...rest, backupKeyOutdated: true } : rest)]);
  }
  return backupState(core);
}

// ---- Recovery R2: password or authenticator lost (spec §5.3) --------------------------------------------------------

/** What `recoverBegin` keeps between the two calls. Memory only, never stored: a reload starts the flow again. */
interface BegunRecovery {
  username: string;
  recoveryAuthKey: Bytes;
  backupKey: Bytes;
  backup: BackupContent;
  backupVersion: number;
  deviceListVersion: number;
  nextDeviceId: number;
}

const begun = new WeakMap<Core, BegunRecovery>();

/** Inside the queue. An empty store, or a signed-out account of the same username. */
export async function recoverBegin(
  core: Core,
  a: { username: string; recoveryCode: string },
): Promise<{ totp: { secret: string; otpauthUri: string } }> {
  const username = normalizeUsername(a.username);
  if (username === null) throw new OrbitError('invalid_request');
  const account = await loadAccount(core.store);
  if (account !== undefined && account.token !== null) throw new OrbitError('invalid_state');
  if (
    (await core.store.get(keys.awaitingIdentity)) !== undefined ||
    (await core.store.get(keys.pendingSignup)) !== undefined
  ) {
    throw new OrbitError('invalid_state');
  }
  if (account !== undefined && account.username !== username) throw new OrbitError('identity_required');

  let recovery: ReturnType<typeof deriveRecoveryKeys>;
  try {
    recovery = deriveRecoveryKeys(a.recoveryCode);
  } catch {
    throw new OrbitError('invalid_recovery_code');
  }
  let res;
  try {
    res = await core.api.recoveryStart({ username, recoveryAuthKey: toBase64Url(recovery.recoveryAuthKey) });
  } catch (e) {
    if (e instanceof OrbitError && e.code === 'invalid_credentials') throw new OrbitError('invalid_recovery_code');
    throw e;
  }
  // A server must not answer below the backup mark a signed-out local account holds.
  if (account !== undefined && res.backupVersion < account.backupVersion) throw new OrbitError('bad_response');
  let backup: BackupContent;
  try {
    backup = decodeBackup(decryptBackup(recovery.backupKey, fromBase64Url(res.backup)));
  } catch (e) {
    if (e instanceof OrbitError) throw e;
    throw new OrbitError('invalid_recovery_code');
  }
  checkBackupSeq(backup, res.backupVersion, account?.backupVersion ?? null);
  let identity;
  try {
    identity = identityFromPrivateKey(fromBase64Url(backup.identityPrivateKey));
  } catch {
    throw new OrbitError('bad_response');
  }
  if (account !== undefined) {
    const stored = identityFromPrivateKey(fromBase64Url(account.identityPrivateKey));
    if (toBase64Url(stored.signing.publicKey) !== toBase64Url(identity.signing.publicKey)) throw new OrbitError('bad_response');
  }
  begun.set(core, {
    username,
    recoveryAuthKey: recovery.recoveryAuthKey,
    backupKey: recovery.backupKey,
    backup,
    backupVersion: res.backupVersion,
    deviceListVersion: res.deviceListVersion,
    nextDeviceId: res.nextDeviceId,
  });
  return { totp: { secret: res.totp.secret, otpauthUri: res.totp.otpauthUri } };
}

/** Inside the queue. Needs a begun recovery; the store is untouched until the server accepted the reset. */
export async function recoverFinish(core: Core, a: { password: string; code: string }): Promise<void> {
  const r = begun.get(core);
  if (r === undefined) throw new OrbitError('invalid_state');
  if (typeof a.password !== 'string' || a.password.length === 0 || typeof a.code !== 'string') throw new OrbitError('invalid_request');
  const account = await loadAccount(core.store);
  if (account !== undefined && (account.token !== null || account.username !== r.username)) throw new OrbitError('invalid_state');
  if ((await core.store.get(keys.awaitingIdentity)) !== undefined) throw new OrbitError('invalid_state');

  const listVersion = r.deviceListVersion + 1;
  // A server may not answer below the own-list mark the backup or this store holds (a rollback of the list).
  if (listVersion <= Math.max(r.backup.ownListVersion, account?.ownListVersion ?? 0)) throw new OrbitError('bad_response');
  const identity = identityFromPrivateKey(fromBase64Url(r.backup.identityPrivateKey));

  const salt = randomBytes(LIMITS.saltBytes);
  let authKey: string;
  try {
    authKey = toBase64Url(derivePasswordAuthKey(a.password, salt));
  } catch {
    throw new OrbitError('invalid_request');
  }
  const now = core.clock.now();
  const gen = generateDeviceKeys(identity, account?.nextSignedPreKeyId ?? 1, account?.nextOneTimePreKeyId ?? 1, now);
  const signedList = signDeviceList(identity, { username: r.username, version: listVersion, deviceIds: [r.nextDeviceId] });

  const local = (await listJson<ContactRecord>(core.store, keys.contactPrefix)).map((e) => e.value).filter((c) => c.username !== r.username);
  const merged = mergeBackup(
    {
      contacts: local,
      ownListVersion: Math.max(account?.ownListVersion ?? 0, listVersion),
      ...(account?.profileKey === undefined || account.rotationPending === true ? {} : { profileKey: account.profileKey }),
      ...(account?.settings === undefined ? {} : { settings: account.settings }),
    },
    r.backup,
  );
  merged.content.identityPrivateKey = r.backup.identityPrivateKey;
  // The version the server stores this backup under.
  merged.content.seq = r.backupVersion + 1;
  const backup = toBase64Url(encryptBackup(r.backupKey, encodeBackup(merged.content)));

  // From the post on, the server may have reset and consumed the authenticator code. Only a refused code (a typo)
  // leaves the begun state usable; any other outcome ends it, and the next attempt starts again at `recoverBegin`.
  try {
    const session = await core.api.recoveryFinish({
      username: r.username,
      recoveryAuthKey: toBase64Url(r.recoveryAuthKey),
      newSalt: toBase64Url(salt),
      newAuthKey: authKey,
      code: a.code,
      signedPreKey: gen.putKeysRequest.signedPreKey!,
      oneTimePreKeys: gen.putKeysRequest.oneTimePreKeys!,
      signedDeviceList: { username: r.username, version: listVersion, deviceIds: signedList.list.deviceIds, signature: toBase64Url(signedList.signature) },
      backup,
      backupBaseVersion: r.backupVersion,
    });
    // The list just signed names `nextDeviceId`; any other id would leave this device outside its own list.
    if (session.deviceId !== r.nextDeviceId) throw new OrbitError('bad_response');

    const next: AccountRecord = {
      v: 1,
      username: r.username,
      identityPrivateKey: r.backup.identityPrivateKey,
      deviceId: session.deviceId,
      token: session.token,
      setup: 'complete',
      nextSignedPreKeyId: gen.nextSignedPreKeyId,
      nextOneTimePreKeyId: gen.nextOneTimePreKeyId,
      leftoverDeviceId: null,
      backupVersion: r.backupVersion + 1,
      ownListVersion: merged.content.ownListVersion,
      backupKey: toBase64Url(r.backupKey),
      // The reset cleared the server's token hash; a profile key this store already holds is registered again. Without
      // one, the backup's key is used: the contacts hold it already, so it is registered but not shared again.
      ...(account?.profileKey !== undefined
        ? {
            profileKey: account.profileKey,
            ...(account.profileKeyShared === undefined ? {} : { profileKeyShared: account.profileKeyShared }),
            ...(account.rotationPending === undefined ? {} : { rotationPending: account.rotationPending }),
          }
        : r.backup.profileKey === undefined
          ? {}
          : { profileKey: r.backup.profileKey, profileKeyShared: true }),
      deliveryTokenRegistered: false,
      ...(merged.content.settings === undefined ? {} : { settings: merged.content.settings }),
    };
    const ops = [
      put(keys.account, next),
      put(keys.signedPreKey(gen.signed.id), gen.signed),
      ...gen.otps.map((k) => put(keys.oneTimePreKey(k.id), k)),
      ...restoredContacts({ ...merged.content, contacts: merged.contactsToAdd }, now, { profileKeySent: account?.profileKey === undefined && r.backup.profileKey !== undefined }).map((c) => {
        const record = restoredOver(local.find((s) => s.username === c.username), c);
        return record === null ? null : put(keys.contact(c.username), record);
      }).flatMap((op) => op ?? []),
    ];
    await core.store.batch(ops);
  } catch (e) {
    if (!(e instanceof OrbitError && e.code === 'invalid_credentials')) begun.delete(core);
    throw e;
  }
  begun.delete(core);
}
