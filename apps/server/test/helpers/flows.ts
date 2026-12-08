import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import type { RecoveryFinishRequest, RecoveryStartResponse } from '@orbit/protocol';
import type { FakeClock } from './clock';
import {
  backupWire,
  oneTimePreKeysWire,
  signedListWire,
  signedPreKeyWire,
  totpCode,
  type Fixture,
} from './fixture';
import { http } from './http';

const b = toBase64Url;

export interface Recovered {
  token: string;
  deviceId: number;
  /** The replacement authenticator secret (base32) that `recovery/start` handed out. */
  totpSecret: string;
  started: RecoveryStartResponse;
  finish: RecoveryFinishRequest;
}

/**
 * A whole recovery-code reset through the HTTP API, as a client would run it: `start` with the
 * fixture's recovery key, then `finish` with the new password, a code for the new secret, a signed
 * prekey and one-time prekeys for the one new device, a signed list `[nextDeviceId]` at the next
 * version and a fresh backup. The new device id is read from the account's counter.
 */
export async function recoverAccount(
  app: FastifyInstance,
  clock: FakeClock,
  f: Fixture,
  creds: { salt: Uint8Array; authKey: Uint8Array },
  opts: { ip?: string } = {},
): Promise<Recovered> {
  const client = http(app);
  const o = opts.ip === undefined ? {} : { ip: opts.ip };
  const begun = await client.post(
    '/v1/recovery/start',
    { username: f.username, recoveryAuthKey: b(f.recoveryAuthKey) },
    undefined,
    o,
  );
  if (begun.status !== 200) throw new Error(`recovery start failed with ${begun.status}`);
  const started: RecoveryStartResponse = begun.body;
  const { rows } = await app.ctx.pool.query('SELECT next_device_id FROM accounts WHERE username = $1', [
    f.username.toLowerCase(),
  ]);
  const nextDeviceId: number = rows[0].next_device_id;
  const finish: RecoveryFinishRequest = {
    username: f.username,
    recoveryAuthKey: b(f.recoveryAuthKey),
    newSalt: b(creds.salt),
    newAuthKey: b(creds.authKey),
    code: totpCode(started.totp.secret, clock.now()),
    signedPreKey: signedPreKeyWire(f, 7),
    oneTimePreKeys: oneTimePreKeysWire(1, 5),
    signedDeviceList: signedListWire(f, started.deviceListVersion + 1, [nextDeviceId]),
    backup: backupWire(f, randomBytes(48)),
    backupBaseVersion: started.backupVersion,
  };
  const done = await client.post('/v1/recovery/finish', finish, undefined, o);
  if (done.status !== 200) throw new Error(`recovery finish failed with ${done.status}`);
  return { token: done.body.token, deviceId: done.body.deviceId, totpSecret: started.totp.secret, started, finish };
}
