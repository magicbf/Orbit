import {
  decryptBackup,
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
import { completeSetup, verifiedList } from './account';
import { decodeBackup, encodeBackup, mergeBackup, restoredContacts, type BackupContact, type BackupContent } from './backup';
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
  let backup: BackupContent;
  try {
    backup = decodeBackup(decryptBackup(recovery.backupKey, fromBase64Url(res.backup)));
  } catch (e) {
    if (e instanceof OrbitError) throw e;
    throw new OrbitError('invalid_recovery_code');
  }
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
  const merged = mergeBackup({ contacts: local, ownListVersion: Math.max(account?.ownListVersion ?? 0, listVersion) }, r.backup);
  merged.content.identityPrivateKey = r.backup.identityPrivateKey;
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
    };
    const ops = [
      put(keys.account, next),
      put(keys.signedPreKey(gen.signed.id), gen.signed),
      ...gen.otps.map((k) => put(keys.oneTimePreKey(k.id), k)),
      ...restoredContacts({ ...merged.content, contacts: merged.contactsToAdd }, now).map((c) => {
        const existing = local.find((s) => s.username === c.username);
        // A record that only lacked a pin keeps its counters and history.
        return put(keys.contact(c.username), existing === undefined ? c : { ...existing, identityKey: c.identityKey, state: 'trusted', changedKey: null, updatedAt: now });
      }),
    ];
    await core.store.batch(ops);
  } catch (e) {
    if (!(e instanceof OrbitError && e.code === 'invalid_credentials')) begun.delete(core);
    throw e;
  }
  begun.delete(core);
}
