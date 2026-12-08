import { concat, u16be, u32be, u64be, u8, utf8, type Bytes } from './bytes';
import { CryptoError } from './errors';
import type { IdentityKeyPair } from './identity';
import { sign, verify } from './primitives';

export interface DeviceList {
  username: string;
  version: number;
  deviceIds: number[];
}

export interface SignedDeviceList {
  list: DeviceList;
  signature: Bytes;
}

const FORMAT_VERSION = 0x01;
const MAX_DEVICES = 64;
const MAX_USERNAME_BYTES = 255;
const SIGNATURE_LEN = 64;
const IDENTITY_KEY_LEN = 32;
const PREFIX = utf8('Orbit_DeviceList_v1');
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function badLength(message: string): CryptoError {
  return new CryptoError('bad_length', message);
}

function checkVersion(n: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0) throw badLength(`${what} out of range`);
}

function checkUsername(username: string): Bytes {
  const bytes = utf8(username);
  if (bytes.length < 1 || bytes.length > MAX_USERNAME_BYTES) throw badLength('username length out of range');
  try {
    if (STRICT_UTF8.decode(bytes) !== username) throw badLength('username is not well-formed');
  } catch (e) {
    if (e instanceof CryptoError) throw e;
    throw badLength('username is not well-formed');
  }
  return bytes;
}

/** Validates and returns a sorted copy of the ids. */
function sortedIds(ids: number[]): number[] {
  if (ids.length < 1 || ids.length > MAX_DEVICES) throw badLength('device count out of range');
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw badLength('device id out of range');
  }
  const sorted = [...ids].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1]) throw badLength('duplicate device id');
  }
  return sorted;
}

/** `0x01 ‖ u8 len ‖ username ‖ u64be(version) ‖ u16be(count) ‖ u32be ids` (ids ascending). */
export function encodeDeviceList(list: DeviceList): Bytes {
  const name = checkUsername(list.username);
  checkVersion(list.version, 'version');
  const ids = sortedIds(list.deviceIds);
  return concat(
    u8(FORMAT_VERSION),
    u8(name.length),
    name,
    u64be(list.version),
    u16be(ids.length),
    ...ids.map((id) => u32be(id)),
  );
}

export function signDeviceList(identity: IdentityKeyPair, list: DeviceList): SignedDeviceList {
  const encoded = encodeDeviceList(list);
  const signature = sign(identity.signing.privateKey, concat(PREFIX, encoded));
  return {
    list: { username: list.username, version: list.version, deviceIds: sortedIds(list.deviceIds) },
    signature,
  };
}

export function verifyDeviceList(identityKey: Bytes, signed: SignedDeviceList, minVersion: number): DeviceList {
  if (identityKey.length !== IDENTITY_KEY_LEN) throw badLength('identity key must be 32 bytes');
  checkVersion(minVersion, 'minVersion');
  const encoded = encodeDeviceList(signed.list);
  if (signed.signature.length !== SIGNATURE_LEN || !verify(identityKey, concat(PREFIX, encoded), signed.signature)) {
    throw new CryptoError('bad_signature');
  }
  if (signed.list.version < minVersion) throw new CryptoError('stale_device_list');
  return {
    username: signed.list.username,
    version: signed.list.version,
    deviceIds: sortedIds(signed.list.deviceIds),
  };
}
