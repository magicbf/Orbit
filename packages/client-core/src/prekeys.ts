import { generateOneTimePreKeys, generateSignedPreKey, toBase64Url, type IdentityKeyPair } from '@orbit/crypto';
import type { PutKeysRequest } from '@orbit/protocol';
import { TIMING } from './constants';
import type { OneTimePreKeyRecord, SignedPreKeyRecord } from './state';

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
  const spk = generateSignedPreKey(identity, nextSignedId, now);
  const signed: SignedPreKeyRecord = {
    id: spk.id,
    privateKey: toBase64Url(spk.keyPair.privateKey),
    publicKey: toBase64Url(spk.keyPair.publicKey),
    signature: toBase64Url(spk.signature),
    createdAt: now,
    retiredAt: null,
  };
  const otps: OneTimePreKeyRecord[] = generateOneTimePreKeys(nextOtpId, TIMING.initialOneTimePreKeys).map((k) => ({
    id: k.id,
    privateKey: toBase64Url(k.keyPair.privateKey),
    publicKey: toBase64Url(k.keyPair.publicKey),
  }));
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
