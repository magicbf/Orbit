import { concat, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { identityDhPublic, verifyPreKeyBundle, type IdentityKeyPair, type PreKeyBundle } from './identity';
import { hkdf, x25519, x25519KeyPair, type KeyPair } from './primitives';

const KEY_LEN = 32;
const X3DH_INFO = 'Orbit_X3DH_v1';

export interface X3dhInitResult {
  sharedSecret: Bytes;
  associatedData: Bytes;
  ephemeralPublic: Bytes;
  signedPreKeyId: number;
  oneTimePreKeyId?: number;
}

function deriveSecret(dh1: Bytes, dh2: Bytes, dh3: Bytes, dh4: Bytes | undefined): Bytes {
  const ikm = concat(new Uint8Array(KEY_LEN).fill(0xff), dh1, dh2, dh3, ...(dh4 ? [dh4] : []));
  return hkdf(ikm, new Uint8Array(KEY_LEN), X3DH_INFO, KEY_LEN);
}

/** Initiator (A) side of X3DH. Verifies the bundle first; the ephemeral private key is discarded. */
export function x3dhInitiate(ours: IdentityKeyPair, bundle: PreKeyBundle): X3dhInitResult {
  verifyPreKeyBundle(bundle);
  const ikBDh = identityDhPublic(bundle.identityKey);
  const ephemeral = x25519KeyPair();
  const dh1 = x25519(ours.dh.privateKey, bundle.signedPreKey);
  const dh2 = x25519(ephemeral.privateKey, ikBDh);
  const dh3 = x25519(ephemeral.privateKey, bundle.signedPreKey);
  const dh4 = bundle.oneTimePreKey ? x25519(ephemeral.privateKey, bundle.oneTimePreKey) : undefined;
  const result: X3dhInitResult = {
    sharedSecret: deriveSecret(dh1, dh2, dh3, dh4),
    associatedData: concat(ours.signing.publicKey, bundle.identityKey),
    ephemeralPublic: ephemeral.publicKey,
    signedPreKeyId: bundle.signedPreKeyId,
  };
  if (bundle.oneTimePreKeyId !== undefined) result.oneTimePreKeyId = bundle.oneTimePreKeyId;
  return result;
}

/** Responder (B) side of X3DH. */
export function x3dhRespond(
  ours: IdentityKeyPair,
  signedPreKey: KeyPair,
  oneTimePreKey: KeyPair | undefined,
  theirIdentityKey: Bytes,
  theirEphemeral: Bytes,
): { sharedSecret: Bytes; associatedData: Bytes } {
  if (theirIdentityKey.length !== KEY_LEN || theirEphemeral.length !== KEY_LEN) {
    throw new CryptoError('bad_length');
  }
  const ikADh = identityDhPublic(theirIdentityKey);
  const dh1 = x25519(signedPreKey.privateKey, ikADh);
  const dh2 = x25519(ours.dh.privateKey, theirEphemeral);
  const dh3 = x25519(signedPreKey.privateKey, theirEphemeral);
  const dh4 = oneTimePreKey ? x25519(oneTimePreKey.privateKey, theirEphemeral) : undefined;
  return {
    sharedSecret: deriveSecret(dh1, dh2, dh3, dh4),
    associatedData: concat(theirIdentityKey, ours.signing.publicKey),
  };
}
