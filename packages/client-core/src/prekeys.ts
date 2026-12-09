import {
  fromBase64Url,
  generateOneTimePreKeys,
  generateSignedPreKey,
  identityFromPrivateKey,
  toBase64Url,
  type IdentityKeyPair,
} from '@orbit/crypto';
import type { PutKeysRequest } from '@orbit/protocol';
import { TIMING } from './constants';
import type { Core } from './core';
import { OrbitError } from './errors';
import {
  del,
  keys,
  listJson,
  put,
  requireSignedIn,
  type OneTimePreKeyRecord,
  type SignedPreKeyRecord,
} from './state';
import type { StoreOp } from './types';

function newSignedPreKey(identity: IdentityKeyPair, id: number, now: number): SignedPreKeyRecord {
  const spk = generateSignedPreKey(identity, id, now);
  return {
    id: spk.id,
    privateKey: toBase64Url(spk.keyPair.privateKey),
    publicKey: toBase64Url(spk.keyPair.publicKey),
    signature: toBase64Url(spk.signature),
    createdAt: now,
    retiredAt: null,
  };
}

function newOneTimePreKeys(startId: number, count: number): OneTimePreKeyRecord[] {
  return generateOneTimePreKeys(startId, count).map((k) => ({
    id: k.id,
    privateKey: toBase64Url(k.keyPair.privateKey),
    publicKey: toBase64Url(k.keyPair.publicKey),
  }));
}

/** A signed prekey and the initial one-time prekeys for a new device id, with the request that uploads them. */
export function generateDeviceKeys(
  identity: IdentityKeyPair,
  nextSignedId: number,
  nextOtpId: number,
  now: number,
): {
  signed: SignedPreKeyRecord;
  otps: OneTimePreKeyRecord[];
  nextSignedPreKeyId: number;
  nextOneTimePreKeyId: number;
  putKeysRequest: PutKeysRequest;
} {
  const signed = newSignedPreKey(identity, nextSignedId, now);
  const otps = newOneTimePreKeys(nextOtpId, TIMING.initialOneTimePreKeys);
  return {
    signed,
    otps,
    nextSignedPreKeyId: nextSignedId + 1,
    nextOneTimePreKeyId: nextOtpId + otps.length,
    putKeysRequest: {
      signedPreKey: { id: signed.id, publicKey: signed.publicKey, signature: signed.signature },
      oneTimePreKeys: otps.map((k) => ({ id: k.id, publicKey: k.publicKey })),
    },
  };
}

/**
 * Keeps the server's supply of prekeys healthy: uploads the newest signed prekey if its upload is still open,
 * rotates it once it is older than `signedPreKeyRotateMs`, tops the one-time prekeys up when the server count falls
 * below `preKeyLowWater`, and forgets retired signed prekeys after `retiredSignedPreKeyKeepMs`.
 *
 * New private keys and the advanced counters are stored in one batch before they are uploaded, so a failed or
 * half-acknowledged upload never loses a key; the error is rethrown and the next call carries on. A failed
 * signed-prekey upload (or the write that records it) still lets the one-time prekey step run; its error is rethrown
 * at the end (a failure of the one-time step itself wins). Does nothing while
 * the login steps are open (`completeSetup` uploads the first keys). Never calls `core.queue.run`: the caller holds it.
 */
export async function ensurePreKeys(core: Core): Promise<void> {
  let account = await requireSignedIn(core.store);
  if (account.setup !== 'complete') return;
  const now = core.clock.now();

  const signedKeys = (await listJson<SignedPreKeyRecord>(core.store, keys.signedPreKeyPrefix)).map((e) => e.value);
  // Writes owed from earlier steps ride along with the next batch; the last step flushes what is left.
  let pending: StoreOp[] = signedKeys
    .filter((k) => k.retiredAt !== null && now - k.retiredAt > TIMING.retiredSignedPreKeyKeepMs)
    .map((k) => del(keys.signedPreKey(k.id)));
  const write = async (ops: StoreOp[]): Promise<void> => {
    const all = [...pending, ...ops];
    pending = [];
    if (all.length > 0) await core.store.batch(all);
  };

  const current = signedKeys.filter((k) => k.retiredAt === null).at(-1);
  if (current === undefined) throw new OrbitError('invalid_state');

  // 1. A signed prekey the server may not hold yet: the one stored by an earlier rotation whose upload failed.
  let toUpload: SignedPreKeyRecord | undefined;
  if (account.signedPreKeyUploaded !== undefined && account.signedPreKeyUploaded !== current.id) {
    toUpload = current;
    await write([]);
  } else if (now - current.createdAt > TIMING.signedPreKeyRotateMs) {
    // 2. Rotation: the new key, the retired one and the counters together, before any upload.
    const identity = storedIdentity(account.identityPrivateKey);
    const next = newSignedPreKey(identity, account.nextSignedPreKeyId, now);
    account = { ...account, nextSignedPreKeyId: next.id + 1, signedPreKeyUploaded: current.id };
    await write([
      put(keys.account, account),
      put(keys.signedPreKey(current.id), { ...current, retiredAt: now } satisfies SignedPreKeyRecord),
      put(keys.signedPreKey(next.id), next),
    ]);
    toUpload = next;
  }
  // A failed signed-prekey upload does not hold back the one-time prekeys: it is rethrown after them.
  let signedFailure: { error: unknown } | undefined;
  if (toUpload !== undefined) {
    try {
      await core.api.putKeys({ signedPreKey: { id: toUpload.id, publicKey: toUpload.publicKey, signature: toUpload.signature } });
      account = { ...account, signedPreKeyUploaded: toUpload.id };
      await core.store.batch([put(keys.account, account)]);
    } catch (e) {
      signedFailure = { error: e };
    }
  }

  // 3. One-time prekeys.
  if ((await core.api.keyCount()) < TIMING.preKeyLowWater) {
    const otps = newOneTimePreKeys(account.nextOneTimePreKeyId, TIMING.preKeyTopUp);
    account = { ...account, nextOneTimePreKeyId: account.nextOneTimePreKeyId + otps.length };
    await write([put(keys.account, account), ...otps.map((k) => put(keys.oneTimePreKey(k.id), k))]);
    await core.api.putKeys({ oneTimePreKeys: otps.map((k) => ({ id: k.id, publicKey: k.publicKey })) });
  }
  await write([]);
  if (signedFailure !== undefined) throw signedFailure.error;
}

/** The account's identity key pair; a damaged stored key is `invalid_state`. */
export function storedIdentity(identityPrivateKey: string): IdentityKeyPair {
  try {
    return identityFromPrivateKey(fromBase64Url(identityPrivateKey));
  } catch {
    throw new OrbitError('invalid_state');
  }
}
