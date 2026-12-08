import { randomBytes as nodeRandomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  derivePasswordAuthKey,
  deriveRecoveryKeys,
  encryptBackup,
  fromBase64Url,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateRecoveryCode,
  generateSignedPreKey,
  randomBytes,
  signDeviceList,
  solvePow,
  toBase64Url,
  type Bytes,
  type IdentityKeyPair,
} from '@orbit/crypto';
import type {
  CreateAccountRequest,
  OneTimePreKeyWire,
  SignedDeviceListWire,
  SignedPreKeyWire,
} from '@orbit/protocol';
import type { FakeClock } from './clock';
import { http } from './http';

export interface Fixture {
  username: string;
  password: string;
  salt: Bytes;
  authKey: Bytes;
  recoveryCode: string;
  recoveryAuthKey: Bytes;
  backupKey: Bytes;
  identity: IdentityKeyPair;
}

/** One real client-side Argon2id run per fixture; everything else is cheap. */
export async function makeFixture(username?: string): Promise<Fixture> {
  const salt = randomBytes(16);
  const password = `pw-${nodeRandomBytes(12).toString('hex')}`;
  const recoveryCode = generateRecoveryCode();
  const { recoveryAuthKey, backupKey } = deriveRecoveryKeys(recoveryCode);
  return {
    username: username ?? `user_${nodeRandomBytes(6).toString('hex')}`,
    password,
    salt,
    authKey: derivePasswordAuthKey(password, salt),
    recoveryCode,
    recoveryAuthKey,
    backupKey,
    identity: generateIdentityKeyPair(),
  };
}

export function signedPreKeyWire(f: Fixture, id: number): SignedPreKeyWire {
  const spk = generateSignedPreKey(f.identity, id);
  return { id, publicKey: toBase64Url(spk.keyPair.publicKey), signature: toBase64Url(spk.signature) };
}

export function oneTimePreKeysWire(startId: number, count: number): OneTimePreKeyWire[] {
  return generateOneTimePreKeys(startId, count).map((k) => ({
    id: k.id,
    publicKey: toBase64Url(k.keyPair.publicKey),
  }));
}

/** A device list signed by the fixture's identity, for the stored (lowercase) username. */
export function signedListWire(f: Fixture, version: number, deviceIds: number[]): SignedDeviceListWire {
  const username = f.username.toLowerCase();
  const signed = signDeviceList(f.identity, { username, version, deviceIds });
  return {
    username,
    version,
    deviceIds: signed.list.deviceIds,
    signature: toBase64Url(signed.signature),
  };
}

export function backupWire(f: Fixture, payload: Bytes = randomBytes(32)): string {
  return toBase64Url(encryptBackup(f.backupKey, payload));
}

export function accountBody(f: Fixture, pow: { challenge: string; nonce: number }): CreateAccountRequest {
  return {
    username: f.username,
    salt: toBase64Url(f.salt),
    authKey: toBase64Url(f.authKey),
    recoveryAuthKey: toBase64Url(f.recoveryAuthKey),
    identityKey: toBase64Url(f.identity.signing.publicKey),
    pow,
  };
}

/** Fetches a challenge, solves it and posts `/v1/accounts` for the fixture. */
export async function beginSignup(
  app: FastifyInstance,
  _clock: FakeClock,
  f: Fixture,
  opts: { ip?: string } = {},
): Promise<{ status: number; body: any }> {
  const client = http(app);
  const issued = await client.get('/v1/signup/challenge', undefined, undefined, opts);
  const nonce = solvePow(fromBase64Url(issued.body.challenge), issued.body.difficultyBits);
  const res = await client.post(
    '/v1/accounts',
    accountBody(f, { challenge: issued.body.challenge, nonce }),
    undefined,
    opts,
  );
  return { status: res.status, body: res.body };
}
