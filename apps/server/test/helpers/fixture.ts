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
  ConfirmAccountRequest,
  CreateAccountRequest,
  OneTimePreKeyWire,
  SignedDeviceListWire,
  SignedPreKeyWire,
} from '@orbit/protocol';
import { hotp, totpStep } from '../../src/totp';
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

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(text: string): Bytes {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of text) {
    buffer = (buffer << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

/** The authenticator code for the 30 s step containing `nowMs`. */
export function totpCode(secretBase32: string, nowMs: number): string {
  return hotp(base32Decode(secretBase32), totpStep(nowMs));
}

/** A valid confirm request: signed prekey id 1, 20 one-time prekeys, list version 1 `[1]`, a backup. */
export function confirmBody(f: Fixture, code: string): ConfirmAccountRequest {
  return {
    username: f.username,
    authKey: toBase64Url(f.authKey),
    code,
    signedPreKey: signedPreKeyWire(f, 1),
    oneTimePreKeys: oneTimePreKeysWire(1, 20),
    signedDeviceList: signedListWire(f, 1, [1]),
    backup: backupWire(f),
  };
}

/** Begins and confirms a sign-up for the fixture; the account ends up active with device 1. */
export async function signUp(
  app: FastifyInstance,
  clock: FakeClock,
  f: Fixture,
  opts: { ip?: string } = {},
): Promise<{ token: string; deviceId: number; totpSecret: string }> {
  const begun = await beginSignup(app, clock, f, opts);
  if (begun.status !== 200) throw new Error(`sign-up begin failed with ${begun.status}`);
  const totpSecret: string = begun.body.totp.secret;
  const res = await http(app).post(
    '/v1/accounts/confirm',
    confirmBody(f, totpCode(totpSecret, clock.now())),
    undefined,
    opts,
  );
  if (res.status !== 200) throw new Error(`sign-up confirm failed with ${res.status}`);
  return { token: res.body.token, deviceId: res.body.deviceId, totpSecret };
}

/**
 * Posts `/v1/login` for the fixture. The code defaults to the one for the clock's current
 * step; `opts` can replace the code, the auth key or the username, or set the client IP.
 */
export async function login(
  app: FastifyInstance,
  f: Fixture,
  totpSecret: string,
  clock: FakeClock,
  opts: { ip?: string; code?: string; authKey?: Bytes; username?: string } = {},
): Promise<{ status: number; body: any; headers: Record<string, string> }> {
  const res = await http(app).post(
    '/v1/login',
    {
      username: opts.username ?? f.username,
      authKey: toBase64Url(opts.authKey ?? f.authKey),
      code: opts.code ?? totpCode(totpSecret, clock.now()),
    },
    undefined,
    opts.ip === undefined ? {} : { ip: opts.ip },
  );
  return { status: res.status, body: res.body, headers: res.headers };
}
