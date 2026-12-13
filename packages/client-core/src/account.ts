import {
  derivePasswordAuthKey,
  deriveRecoveryKeys,
  encryptBackup,
  fromBase64Url,
  generateIdentityKeyPair,
  generateRecoveryCode,
  identityFromPrivateKey,
  randomBytes,
  signDeviceList,
  solvePow,
  toBase64Url,
  verifyDeviceList,
  type Bytes,
  type IdentityKeyPair,
} from '@orbit/crypto';
import { LIMITS, normalizeUsername, type DevicesResponse, type SignedDeviceListWire } from '@orbit/protocol';
import { encodeBackup } from './backup';
import { TIMING } from './constants';
import type { AccountStatus } from './client';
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
  type OneTimePreKeyRecord,
  type OutboxRecord,
  type PendingSignupRecord,
  type SignedPreKeyRecord,
} from './state';
import type { StoreOp } from './types';

/** A defensive bound: a hostile server must not make the client spin for hours (the server's default is 20). */
const MAX_POW_BITS = 32;

// ---- small helpers -----------------------------------------------------------------------

function code(e: unknown): string | undefined {
  return e instanceof OrbitError ? e.code : undefined;
}

function checkPassword(password: unknown): asserts password is string {
  if (typeof password !== 'string' || password.length === 0) throw new OrbitError('invalid_request');
}

function checkCode(c: unknown): asserts c is string {
  if (typeof c !== 'string') throw new OrbitError('invalid_request');
}

/** Argon2id over the password; text that is not well-formed is the caller's mistake. */
export function authKeyFor(password: string, salt: Bytes): string {
  try {
    return toBase64Url(derivePasswordAuthKey(password, salt));
  } catch {
    throw new OrbitError('invalid_request');
  }
}

function decodeStored(b64: string): Bytes {
  try {
    return fromBase64Url(b64);
  } catch {
    throw new OrbitError('invalid_state');
  }
}

function storedIdentity(identityPrivateKey: string): IdentityKeyPair {
  try {
    return identityFromPrivateKey(decodeStored(identityPrivateKey));
  } catch {
    throw new OrbitError('invalid_state');
  }
}

function listWire(identity: IdentityKeyPair, username: string, version: number, deviceIds: number[]): SignedDeviceListWire {
  const signed = signDeviceList(identity, { username, version, deviceIds });
  return { username, version, deviceIds: signed.list.deviceIds, signature: toBase64Url(signed.signature) };
}

/** The server's list, verified with our own identity key. A missing list is version 0 and empty. */
export function verifiedList(
  username: string,
  identity: IdentityKeyPair,
  res: DevicesResponse,
  minVersion = 0,
): { version: number; ids: number[] } {
  const wire = res.deviceList;
  if (wire === null) {
    // A list that once existed is never absent again: that is a rollback.
    if (res.deviceListVersion !== 0 || minVersion > 0) throw new OrbitError('bad_response');
    return { version: 0, ids: [] };
  }
  if (wire.username !== username || wire.version !== res.deviceListVersion) throw new OrbitError('bad_response');
  try {
    const list = verifyDeviceList(
      identity.signing.publicKey,
      { list: { username: wire.username, version: wire.version, deviceIds: wire.deviceIds }, signature: fromBase64Url(wire.signature) },
      0,
    );
    if (list.version < minVersion) throw new OrbitError('bad_response');
    return { version: list.version, ids: list.deviceIds };
  } catch {
    throw new OrbitError('bad_response');
  }
}

/** The own list as the server reports it, checked against the stored high-water mark, which then moves up. */
export async function readOwnList(
  core: Core,
  account: AccountRecord,
  identity: IdentityKeyPair,
  res: DevicesResponse,
): Promise<{ version: number; ids: number[] }> {
  const list = verifiedList(account.username, identity, res, account.ownListVersion ?? 0);
  await markOwnList(core, list.version);
  return list;
}

/** Raises the own-list high-water mark to `version` (never lowers it). `extra` is written in the same batch. */
export async function markOwnList(core: Core, version: number, extra: StoreOp[] = []): Promise<void> {
  const stored = await loadAccount(core.store);
  const ops = [...extra];
  if (stored !== undefined && version > (stored.ownListVersion ?? 0)) {
    // The backup carries the mark, so a higher one makes it pending (when this device keeps a backup).
    if (stored.backupKey !== undefined) core.backupChanged?.();
    ops.push(put(keys.account, { ...stored, ownListVersion: version, ...(stored.backupKey === undefined ? {} : { backupDirty: true }) }));
  }
  if (ops.length > 0) await core.store.batch(ops);
}

function sameIds(a: number[], b: number[]): boolean {
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/**
 * Reads, verifies and republishes the own device list. `next` gets the listed ids and the server's device rows and
 * returns the ids to publish, or null when nothing needs publishing (it may throw to refuse). Up to
 * `TIMING.staleRetries` attempts on `stale_device_list`, re-reading each time. Returns the list it published (at the
 * version it replaced plus one), or null when `next` found nothing to publish.
 */
export async function republish(
  core: Core,
  username: string,
  identity: IdentityKeyPair,
  next: (listed: number[], rows: number[]) => number[] | null,
): Promise<{ previous: number; version: number; ids: number[] } | null> {
  // `staleRetries` is the total number of attempts, the first one included.
  for (let attempt = 0; attempt < TIMING.staleRetries; attempt++) {
    const res = await core.api.devices();
    const account = await loadAccount(core.store);
    const cur =
      account === undefined ? verifiedList(username, identity, res) : await readOwnList(core, account, identity, res);
    const ids = next(
      cur.ids,
      res.devices.map((d) => d.id),
    );
    if (ids === null) return null;
    try {
      const wire = listWire(identity, username, cur.version + 1, ids);
      await core.api.putDeviceList(wire);
      await markOwnList(core, wire.version);
      return { previous: cur.version, version: wire.version, ids: wire.deviceIds };
    } catch (e) {
      if (code(e) !== 'stale_device_list') throw e;
    }
  }
  throw new OrbitError('stale_device_list');
}

// ---- sign-up -----------------------------------------------------------------------------

export async function signUpBegin(
  core: Core,
  a: { username: string; password: string },
): Promise<{ recoveryCode: string; totp: { secret: string; otpauthUri: string } }> {
  const username = normalizeUsername(a.username);
  if (username === null) throw new OrbitError('invalid_request');
  checkPassword(a.password);
  // An identity already held here (signed in or out) is never replaced by a sign-up; `logout({wipe: true})` first.
  if ((await loadAccount(core.store)) !== undefined) throw new OrbitError('invalid_state');
  // ... nor over a browser that is waiting to be linked or restored.
  if ((await core.store.get(keys.awaitingIdentity)) !== undefined) throw new OrbitError('invalid_state');

  const salt = randomBytes(LIMITS.saltBytes);
  const recoveryCode = generateRecoveryCode();
  const { recoveryAuthKey, backupKey } = deriveRecoveryKeys(recoveryCode);
  const identity = generateIdentityKeyPair();
  const identityPrivateKey = toBase64Url(identity.signing.privateKey);
  const authKey = authKeyFor(a.password, salt);
  const backup = toBase64Url(encryptBackup(backupKey, encodeBackup({ v: 4, identityPrivateKey, contacts: [], ownListVersion: 1, seq: 1 })));

  const challenge = await core.api.challenge();
  let nonce: number;
  try {
    if (challenge.difficultyBits > MAX_POW_BITS) throw new OrbitError('bad_response');
    nonce = solvePow(fromBase64Url(challenge.challenge), challenge.difficultyBits);
  } catch {
    throw new OrbitError('bad_response');
  }
  const created = await core.api.createAccount({
    username,
    salt: toBase64Url(salt),
    authKey,
    recoveryAuthKey: toBase64Url(recoveryAuthKey),
    identityKey: toBase64Url(identity.signing.publicKey),
    pow: { challenge: challenge.challenge, nonce },
  });

  // Never the password or the recovery code: the backup is already encrypted, so the backup key is not needed again.
  const pending: PendingSignupRecord = {
    v: 1,
    username,
    salt: toBase64Url(salt),
    identityPrivateKey,
    backup,
    backupKey: toBase64Url(backupKey),
    createdAt: core.clock.now(),
  };
  await core.store.batch([put(keys.pendingSignup, pending)]);
  return { recoveryCode, totp: { secret: created.totp.secret, otpauthUri: created.totp.otpauthUri } };
}

export async function signUpConfirm(core: Core, a: { password: string; code: string }): Promise<void> {
  const pending = await readJson<PendingSignupRecord>(core.store, keys.pendingSignup);
  if (pending === undefined) throw new OrbitError('invalid_state');
  checkPassword(a.password);
  checkCode(a.code);
  const identity = storedIdentity(pending.identityPrivateKey);
  const authKey = authKeyFor(a.password, decodeStored(pending.salt));
  const now = core.clock.now();
  const gen = generateDeviceKeys(identity, 1, 1, now);
  const session = await core.api.confirmAccount({
    username: pending.username,
    authKey,
    code: a.code,
    signedPreKey: gen.putKeysRequest.signedPreKey!,
    oneTimePreKeys: gen.putKeysRequest.oneTimePreKeys!,
    signedDeviceList: listWire(identity, pending.username, 1, [1]),
    backup: pending.backup,
  });
  // The list just signed names device 1; any other id would leave this device outside its own list.
  if (session.deviceId !== 1) throw new OrbitError('bad_response');

  const account: AccountRecord = {
    v: 1,
    username: pending.username,
    identityPrivateKey: pending.identityPrivateKey,
    deviceId: session.deviceId,
    token: session.token,
    setup: 'complete',
    nextSignedPreKeyId: gen.nextSignedPreKeyId,
    nextOneTimePreKeyId: gen.nextOneTimePreKeyId,
    leftoverDeviceId: null,
    backupVersion: 1,
    ...(pending.backupKey === undefined ? {} : { backupKey: pending.backupKey }),
  };
  await core.store.batch([
    put(keys.account, account),
    put(keys.signedPreKey(gen.signed.id), gen.signed),
    ...gen.otps.map((k) => put(keys.oneTimePreKey(k.id), k)),
    del(keys.pendingSignup),
  ]);
}

// ---- login -------------------------------------------------------------------------------

export async function login(core: Core, a: { username: string; password: string; code: string }): Promise<void> {
  const stored = await loadAccount(core.store);
  if (stored !== undefined && stored.token !== null) throw new OrbitError('invalid_state');
  if (stored === undefined && (await core.store.get(keys.awaitingIdentity)) !== undefined) throw new OrbitError('invalid_state');
  const username = normalizeUsername(a.username);
  // Without an account record, a pending sign-up for this name may hold the identity: its confirm reply was lost.
  const pending = stored === undefined ? await readJson<PendingSignupRecord>(core.store, keys.pendingSignup) : undefined;
  const account: AccountRecord | undefined =
    stored ??
    (pending === undefined
      ? undefined
      : {
          v: 1,
          username: pending.username,
          identityPrivateKey: pending.identityPrivateKey,
          deviceId: null,
          token: null,
          setup: 'complete',
          nextSignedPreKeyId: 1,
          nextOneTimePreKeyId: 1,
          // Device 1 exists and is listed, but its token was lost with the reply: completeSetup removes it.
          leftoverDeviceId: 1,
          backupVersion: 1,
          ...(pending.backupKey === undefined ? {} : { backupKey: pending.backupKey }),
        });
  if (account === undefined) return loginWithoutIdentity(core, username, a);
  if (username === null || username !== account.username) throw new OrbitError('identity_required');
  checkPassword(a.password);
  checkCode(a.code);
  const identity = storedIdentity(account.identityPrivateKey);

  const salt = await core.api.salt(username);
  const session = await core.api.login({ username, authKey: authKeyFor(a.password, salt), code: a.code });
  if (pending !== undefined) await provePendingIdentity(core, username, identity, session);

  const gen = generateDeviceKeys(identity, account.nextSignedPreKeyId, account.nextOneTimePreKeyId, core.clock.now());
  const next: AccountRecord = {
    ...account,
    deviceId: session.deviceId,
    token: session.token,
    setup: 'keys',
    nextSignedPreKeyId: gen.nextSignedPreKeyId,
    nextOneTimePreKeyId: gen.nextOneTimePreKeyId,
  };
  await core.store.batch([
    put(keys.account, next),
    put(keys.signedPreKey(gen.signed.id), gen.signed),
    ...gen.otps.map((k) => put(keys.oneTimePreKey(k.id), k)),
    ...(pending !== undefined ? [del(keys.pendingSignup)] : []),
  ]);
  await completeSetup(core);
}

/**
 * A store with no identity at all: the device signs in and keeps only its token, waiting for the identity key to
 * arrive (linking or recovery). Nothing else is stored: no prekeys, no list entry.
 */
async function loginWithoutIdentity(
  core: Core,
  username: string | null,
  a: { password: string; code: string },
): Promise<void> {
  if (username === null) throw new OrbitError('invalid_request');
  checkPassword(a.password);
  checkCode(a.code);
  const salt = await core.api.salt(username);
  const session = await core.api.login({ username, authKey: authKeyFor(a.password, salt), code: a.code });
  const record: AwaitingIdentityRecord = { v: 1, username, deviceId: session.deviceId, token: session.token };
  await core.store.batch([put(keys.awaitingIdentity, record)]);
}

/**
 * A pending identity becomes the account's only once the server's list verifies under it. On any failure the new
 * device is removed again (best effort, which also revokes its token) and nothing is stored.
 */
async function provePendingIdentity(
  core: Core,
  username: string,
  identity: IdentityKeyPair,
  session: { token: string; deviceId: number },
): Promise<void> {
  const api = core.api.forToken(session.token);
  try {
    const res = await api.devices();
    if (res.deviceList === null) throw new OrbitError('bad_response');
    verifiedList(username, identity, res);
  } catch (e) {
    await api.deleteDevice(session.deviceId).catch(() => {});
    throw e;
  }
}

/**
 * Finishes the login steps still open: uploads the stored prekeys ('keys'), then publishes a list that names this
 * device and drops a leftover id ('list'). Idempotent; never calls `core.queue.run` itself.
 */
export async function completeSetup(core: Core): Promise<void> {
  let account = await requireSignedIn(core.store);
  if (account.setup === 'complete') return;
  const identity = storedIdentity(account.identityPrivateKey);

  if (account.setup === 'keys') {
    const signed = (await listJson<SignedPreKeyRecord>(core.store, keys.signedPreKeyPrefix))
      .map((e) => e.value)
      .filter((k) => k.retiredAt === null)
      .at(-1);
    if (signed === undefined) throw new OrbitError('invalid_state');
    const otps = (await listJson<OneTimePreKeyRecord>(core.store, keys.oneTimePreKeyPrefix)).map((e) => ({
      id: e.value.id,
      publicKey: e.value.publicKey,
    }));
    const chunk = LIMITS.maxOneTimePreKeysPerRequest;
    for (let i = 0; i === 0 || i < otps.length; i += chunk) {
      const part = otps.slice(i, i + chunk);
      try {
        await core.api.putKeys({
          ...(i === 0 ? { signedPreKey: { id: signed.id, publicKey: signed.publicKey, signature: signed.signature } } : {}),
          ...(part.length > 0 ? { oneTimePreKeys: part } : {}),
        });
      } catch (e) {
        // The device id is new, so a duplicate can only be our own earlier upload of this chunk whose reply was lost.
        if (code(e) !== 'duplicate_prekey') throw e;
      }
    }
    account = { ...account, setup: 'list', signedPreKeyUploaded: signed.id };
    await core.store.batch([put(keys.account, account)]);
  }

  const own = account.deviceId;
  const leftover = account.leftoverDeviceId;
  await republish(core, account.username, identity, (listed, rows) => {
    const ids = [...new Set([...listed, own])].filter((id) => id !== leftover && rows.includes(id));
    return sameIds(ids, listed) ? null : ids;
  });
  // The leftover device's token was lost with the old local state; removing the row revokes it.
  if (leftover !== null && leftover !== own) await core.api.deleteDevice(leftover);
  await core.store.batch([put(keys.account, { ...account, setup: 'complete', leftoverDeviceId: null })]);
}

// ---- logout ------------------------------------------------------------------------------

/** `server` is true when the device is gone on the server (the DELETE succeeded or met 401) and any list publish needed succeeded or met 401. */
export async function logout(core: Core, o: { wipe?: boolean } = {}): Promise<{ server: boolean }> {
  const account = await loadAccount(core.store);
  let leftover: number | null = null;
  let server = true;
  if (account === undefined) {
    const awaiting = await readJson<AwaitingIdentityRecord>(core.store, keys.awaitingIdentity);
    if (awaiting !== undefined) {
      // No list is published: this device was never named in it. A failed DELETE is not retried: the server's sweep
      // removes an unlisted device within the hour, and the token is useless without the identity.
      await core.api.deleteDevice(awaiting.deviceId).catch((e: unknown) => {
        if (code(e) !== 'invalid_credentials') server = false;
      });
    }
  }
  if (account !== undefined && account.token !== null && account.deviceId !== null) {
    const own = account.deviceId;
    let gone = false;
    // The list first: publishing it needs this device's token, which the DELETE destroys.
    try {
      await republish(core, account.username, storedIdentity(account.identityPrivateKey), (listed, rows) => {
        if (!listed.includes(own)) return null;
        const ids = listed.filter((id) => id !== own && rows.includes(id));
        // The only device: the list stays as it is (docs/protocol.md §8.9).
        return ids.length > 0 ? ids : null;
      });
    } catch (e) {
      if (code(e) === 'invalid_credentials') gone = true;
      else {
        leftover = own;
        server = false;
      }
    }
    if (!gone) {
      try {
        await core.api.deleteDevice(own);
      } catch (e) {
        if (code(e) !== 'invalid_credentials') {
          leftover = own;
          server = false;
        }
      }
    }
  }
  if (o.wipe === true) {
    const all = await core.store.list('');
    await core.store.batch(all.map((e) => del(e.key)));
    return { server };
  }
  await signOutLocally(core, leftover);
  return { server };
}

/** Removes token, device id, sessions, prekeys, held envelopes and stored envelopes; keeps identity, contacts, messages. */
export async function localSignOut(core: Core): Promise<void> {
  await signOutLocally(core, null);
}

async function signOutLocally(core: Core, leftover: number | null): Promise<void> {
  const { store } = core;
  const ops: StoreOp[] = [];
  const account = await loadAccount(store);
  if ((await store.get(keys.awaitingIdentity)) !== undefined) ops.push(del(keys.awaitingIdentity));
  if (account !== undefined) {
    ops.push(
      put(keys.account, {
        ...account,
        deviceId: null,
        token: null,
        setup: 'complete',
        leftoverDeviceId: leftover ?? account.leftoverDeviceId,
      } satisfies AccountRecord),
    );
  }
  for (const prefix of ['session/', 'prekey/', 'held/']) {
    for (const e of await store.list(prefix)) ops.push(del(e.key));
  }
  for (const { key, value } of await listJson<ContactRecord>(store, keys.contactPrefix)) {
    if (value.heldCount !== 0) ops.push(put(key, { ...value, heldCount: 0 }));
  }
  // Stored envelopes belong to the old device's sessions; they are encrypted again after the next login.
  for (const { key, value } of await listJson<OutboxRecord>(store, keys.outboxPrefix)) {
    if (value.legs.some((l) => l.envelopes.length > 0)) {
      ops.push(put(key, { ...value, legs: value.legs.map((l) => ({ ...l, envelopes: [] })) }));
    }
  }
  if (ops.length > 0) await store.batch(ops);
}

// ---- status ------------------------------------------------------------------------------

export async function accountStatus(core: Core): Promise<AccountStatus> {
  const account = await loadAccount(core.store);
  if (account !== undefined && typeof account.token === 'string' && typeof account.deviceId === 'number') {
    return { state: 'signed_in', username: account.username, deviceId: account.deviceId };
  }
  if (account === undefined) {
    const awaiting = await readJson<AwaitingIdentityRecord>(core.store, keys.awaitingIdentity);
    if (awaiting !== undefined) return { state: 'awaiting_identity', username: awaiting.username, deviceId: awaiting.deviceId };
  }
  if ((await core.store.get(keys.pendingSignup)) !== undefined) return { state: 'pending_signup' };
  return account !== undefined ? { state: 'signed_out', username: account.username } : { state: 'signed_out' };
}
