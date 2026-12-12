import { deriveDeliveryToken, fromBase64Url, generateProfileKey, initCrypto, randomBytes, toBase64Url } from '@orbit/crypto';
import { withBackupDirty } from './backup';
import type { Core } from './core';
import { keys, listJson, loadAccount, put, requireSignedIn, type AccountRecord, type ContactRecord, type OutboxRecord } from './state';
import type { StoreOp } from './types';

// The profile key (spec 6.5): 32 random bytes whose derived delivery token the server holds a hash of. Neither the key
// nor the token is logged, put into an error or kept anywhere but the account record (the key) and the wire.

const CONTENT_ID_BYTES = 16;

/**
 * Adds to `batch` one outbox entry of kind `profile_key` to `to`: no message record and no sync leg. The key is not
 * stored in the entry; it is read from the account record when the envelopes are made. `at` defaults to the clock.
 * The caller writes the batch and wakes the outbox.
 */
export function queueProfileKey(core: Core, to: string, batch: StoreOp[], at: number = core.clock.now()): void {
  const id = toBase64Url(randomBytes(CONTENT_ID_BYTES));
  const entry: OutboxRecord = {
    v: 1,
    id,
    at,
    to,
    kind: 'profile_key',
    legs: [{ target: to, version: 0, envelopes: [], done: false }],
    attempts: 0,
    nextAttemptAt: at,
    reason: null,
    staleStreak: 0,
  };
  batch.push(put(keys.outbox(at, id), entry));
}

/**
 * Inside the queue, signed in. Generates and stores the profile key if the account has none; registers its delivery
 * token while `deliveryTokenRegistered` is not true (a failure leaves it false: the next start tries again); and, once
 * `profileKeyShared`, queues a `profile_key` to every trusted contact with a pin that has not been sent one. Sharing
 * waits for the registration, so that a contact's first sealed send finds the token.
 */
export async function ensureProfileKey(core: Core): Promise<void> {
  await initCrypto();
  let account: AccountRecord = await requireSignedIn(core.store);
  if (account.rotationPending === true) {
    // An interrupted rotation: its key is stored; register it and share it.
    await finishRotation(core);
    return;
  }
  if (account.profileKey === undefined) {
    account = withBackupDirty(core, { ...account, profileKey: toBase64Url(generateProfileKey()) });
    await core.store.batch([put(keys.account, account)]);
  }
  if (account.deliveryTokenRegistered !== true) {
    try {
      await core.api.putDeliveryToken(deriveDeliveryToken(fromBase64Url(account.profileKey as string)));
    } catch {
      return;
    }
    // Nothing else of the account may have changed during the request: the queue is held.
    account = { ...((await loadAccount(core.store)) as AccountRecord), deliveryTokenRegistered: true };
    await core.store.batch([put(keys.account, account)]);
  }
  if (account.profileKeyShared !== true) {
    const ops: StoreOp[] = [];
    for (const { value: c } of await listJson<ContactRecord>(core.store, keys.contactPrefix)) {
      if (c.username === account.username || c.state !== 'trusted' || c.identityKey === null || c.profileKeySent === true) continue;
      queueProfileKey(core, c.username, ops);
      ops.push(put(keys.contact(c.username), { ...c, profileKeySent: true } satisfies ContactRecord));
    }
    ops.push(put(keys.account, { ...account, profileKeyShared: true } satisfies AccountRecord));
    await core.store.batch(ops);
  }
}

/**
 * Inside the queue, signed in. Replaces the profile key (after a block, spec 6.7): the new key and `rotationPending`
 * are stored in one batch, then `finishRotation` registers and shares it. A pending rotation keeps its key. A failed
 * registration leaves the rotation pending for the next `start()`. The caller wakes the outbox.
 */
export async function rotateProfileKey(core: Core): Promise<void> {
  await initCrypto();
  const account = await requireSignedIn(core.store);
  if (account.rotationPending !== true) await core.store.batch([put(keys.account, startRotation(account))]);
  await finishRotation(core);
}

/**
 * The account record of a rotation's first step: a new key with `rotationPending` and no registration. A pending
 * rotation keeps its key. A block writes this in the same batch as the block itself, so that no crash can leave a
 * blocked name with the old token still valid.
 */
export function startRotation(account: AccountRecord): AccountRecord {
  if (account.rotationPending === true) return account;
  return { ...account, profileKey: toBase64Url(generateProfileKey()), rotationPending: true, deliveryTokenRegistered: false };
}

/**
 * Registers the pending key's token and, in one batch, clears the flag and queues one `profile_key` per trusted contact
 * with a pin plus one for the account's other devices (the sync leg; they replace their key without registering).
 */
export async function finishRotation(core: Core): Promise<void> {
  const account = await requireSignedIn(core.store);
  if (account.rotationPending !== true || account.profileKey === undefined) return;
  try {
    await core.api.putDeliveryToken(deriveDeliveryToken(fromBase64Url(account.profileKey)));
  } catch {
    return;
  }
  const fresh = (await loadAccount(core.store)) as AccountRecord;
  const { rotationPending: _done, ...rest } = fresh;
  const at = core.clock.now();
  const ops: StoreOp[] = [];
  for (const { value: c } of await listJson<ContactRecord>(core.store, keys.contactPrefix)) {
    if (c.username === account.username || c.state !== 'trusted' || c.identityKey === null) continue;
    queueProfileKey(core, c.username, ops, at);
    ops.push(put(keys.contact(c.username), { ...c, profileKeySent: true } satisfies ContactRecord));
  }
  const id = toBase64Url(randomBytes(CONTENT_ID_BYTES));
  const own: OutboxRecord = {
    v: 1,
    id,
    at,
    to: account.username,
    kind: 'profile_key',
    legs: [{ target: account.username, syncTo: account.username, version: 0, envelopes: [], done: false }],
    attempts: 0,
    nextAttemptAt: at,
    reason: null,
    staleStreak: 0,
  };
  ops.push(put(keys.outbox(at, id), own));
  ops.push(put(keys.account, withBackupDirty(core, { ...rest, deliveryTokenRegistered: true, profileKeyShared: true }) satisfies AccountRecord));
  await core.store.batch(ops);
}
