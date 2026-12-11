import {
  equal,
  fromBase64Url,
  toBase64Url,
  verifyDeviceList,
  verifyPreKeyBundle,
  type Bytes,
  type DeviceList,
  type PreKeyBundle,
  type SignedDeviceList,
} from '@orbit/crypto';
import { OrbitError } from './errors';

export interface VerifiedDevice {
  deviceId: number;
  bundle: PreKeyBundle;
}

export type BundleVerdict =
  | { kind: 'ok'; identityKey: Bytes; list: DeviceList; devices: VerifiedDevice[] }
  /** The pinned key differs; the list verified under the NEW key, nothing else was trusted. */
  | { kind: 'changed'; identityKey: Bytes };

const IDENTITY_KEY_LEN = 32;
/** Protocol limit of devices per account (`docs/protocol.md` §8.7). */
const MAX_DEVICES = 64;

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isU32(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 0xffff_ffff;
}

function bad(): never {
  throw new OrbitError('bad_response');
}

/** Non-empty canonical unpadded base64url, decoded. */
function decodeB64(v: unknown): Bytes {
  if (typeof v !== 'string' || v.length === 0 || !/^[A-Za-z0-9_-]+$/.test(v)) return bad();
  const bytes = fromBase64Url(v);
  return toBase64Url(bytes) === v ? bytes : bad();
}

interface ParsedDevice {
  deviceId: number;
  signedPreKeyId: number;
  signedPreKey: Bytes;
  signedPreKeySignature: Bytes;
  oneTimePreKeyId: number | undefined;
  oneTimePreKey: Bytes | undefined;
}

interface ParsedBundle {
  identityKey: Bytes;
  signed: SignedDeviceList;
  devices: ParsedDevice[];
}

function parseDevice(v: unknown): ParsedDevice {
  if (!isRec(v) || !isU32(v['deviceId'])) return bad();
  const spk = v['signedPreKey'];
  if (!isRec(spk) || !isU32(spk['id'])) return bad();
  const signedPreKey = decodeB64(spk['publicKey']);
  const signedPreKeySignature = decodeB64(spk['signature']);
  const otp = v['oneTimePreKey'];
  let oneTimePreKeyId: number | undefined;
  let oneTimePreKey: Bytes | undefined;
  if (otp !== undefined) {
    // id 0 means "no one-time prekey" in the protocol, so a real one is at least 1.
    if (!isRec(otp) || !isU32(otp['id']) || otp['id'] < 1) return bad();
    oneTimePreKeyId = otp['id'];
    oneTimePreKey = decodeB64(otp['publicKey']);
  }
  return {
    deviceId: v['deviceId'],
    signedPreKeyId: spk['id'],
    signedPreKey,
    signedPreKeySignature,
    oneTimePreKeyId,
    oneTimePreKey,
  };
}

function parseSignedList(v: unknown): SignedDeviceList {
  if (!isRec(v) || typeof v['username'] !== 'string') return bad();
  const version = v['version'];
  const ids = v['deviceIds'];
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return bad();
  if (!Array.isArray(ids) || ids.length > MAX_DEVICES || !ids.every(isU32)) return bad();
  return {
    list: { username: v['username'], version, deviceIds: [...(ids as number[])] },
    signature: decodeB64(v['signature']),
  };
}

function parse(wire: unknown): ParsedBundle {
  if (!isRec(wire)) return bad();
  const identityKey = decodeB64(wire['identityKey']);
  if (identityKey.length !== IDENTITY_KEY_LEN) return bad();
  const signed = parseSignedList(wire['deviceList']);
  const rawDevices = wire['devices'];
  if (!Array.isArray(rawDevices) || rawDevices.length > MAX_DEVICES) return bad();
  return { identityKey, signed, devices: rawDevices.map(parseDevice) };
}

function verifyDevices(parsed: ParsedBundle, list: DeviceList): VerifiedDevice[] {
  const listed = new Set(list.deviceIds);
  const seen = new Set<number>();
  const out: VerifiedDevice[] = [];
  for (const d of parsed.devices) {
    if (seen.has(d.deviceId) || !listed.has(d.deviceId)) return bad();
    seen.add(d.deviceId);
    const bundle: PreKeyBundle = {
      identityKey: parsed.identityKey,
      signedPreKeyId: d.signedPreKeyId,
      signedPreKey: d.signedPreKey,
      signedPreKeySignature: d.signedPreKeySignature,
    };
    if (d.oneTimePreKeyId !== undefined && d.oneTimePreKey !== undefined) {
      bundle.oneTimePreKeyId = d.oneTimePreKeyId;
      bundle.oneTimePreKey = d.oneTimePreKey;
    }
    verifyPreKeyBundle(bundle);
    out.push({ deviceId: d.deviceId, bundle });
  }
  return out;
}

function verifyParsed(
  username: string,
  pinned: Bytes | undefined,
  cachedListVersion: number,
  parsed: ParsedBundle,
): BundleVerdict {
  if (parsed.signed.list.username !== username) return bad();
  const changed = pinned !== undefined && !equal(pinned, parsed.identityKey);
  // A new identity starts its own list at version 1, so the version cached for the old key says nothing about it.
  const list = verifyDeviceList(parsed.identityKey, parsed.signed, changed ? 0 : cachedListVersion);
  if (changed) return { kind: 'changed', identityKey: parsed.identityKey };
  return { kind: 'ok', identityKey: parsed.identityKey, list, devices: verifyDevices(parsed, list) };
}

/**
 * Pure verification of a `GET /v1/bundles/:username` body. Throws `OrbitError('bad_response')` for any malformed,
 * unverifiable or inconsistent value and never any other error type, whatever `wire` is.
 */
export function verifyBundle(
  username: string,
  pinned: Bytes | undefined,
  cachedListVersion: number,
  wire: unknown,
): BundleVerdict {
  try {
    return verifyParsed(username, pinned, cachedListVersion, parse(wire));
  } catch {
    // CryptoError, TypeError from hostile values, or our own bad_response: all one opaque error.
    throw new OrbitError('bad_response');
  }
}
