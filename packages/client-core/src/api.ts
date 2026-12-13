import { toBase64Url as toB64, type Bytes } from '@orbit/crypto';
import {
  ERROR_STATUS,
  type BundleDeviceWire,
  type BundleResponse,
  type IdentityResponse,
  type ConfirmAccountRequest,
  type LinkRequestWire,
  type LinkRequestsResponse,
  type PutRecoveryRequest,
  type RecoveryFinishRequest,
  type RecoveryStartRequest,
  type RecoveryStartResponse,
  DELIVERY_TOKEN_HEADER,
  LIMITS,
  type CreateAccountRequest,
  type CreateAccountResponse,
  type DevicesResponse,
  type ErrorCode,
  type LoginRequest,
  type PutKeysRequest,
  type SendMessagesRequest,
  type SessionResponse,
  type SignedDeviceListWire,
  type SignedPreKeyWire,
  type SignupChallengeResponse,
} from '@orbit/protocol';
import { decodeB64 } from './base64';
import { OrbitError } from './errors';
import type { Transport, TransportRequest, TransportResponse } from './types';

export type SendOutcome =
  | { kind: 'ok' }
  | { kind: 'stale' }
  | { kind: 'not_found' }
  | { kind: 'queue_full' }
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  | { kind: 'busy' }
  | { kind: 'server' }
  | { kind: 'unauthorized' }
  | { kind: 'rejected'; status: number }
  | { kind: 'network' };

/** A sealed send's outcomes: those of a send, plus the answer to a wrong, missing or unknown delivery token. */
export type SealedSendOutcome = SendOutcome | { kind: 'bad_delivery_token' };

/** A sealed call has no session, so another `401` is a refusal (`rejected`), never `unauthorized`. */
export type SealedBundleResult = BundleResponse | { kind: 'bad_delivery_token' } | { kind: 'rejected'; status: number };

// ---- strict shape checks: no coercion, no trust ------------------------------------------

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isUint(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isU32(v: unknown): v is number {
  return isUint(v) && v <= 0xffff_ffff;
}

function isStr(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isB64(v: unknown): v is string {
  return decodeB64(v) !== undefined;
}

/** A blob id: 22 chars of base64url for 16 bytes (the last char has only 4 meaningful bits). */
const BLOB_ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;

function bad(): never {
  throw new OrbitError('bad_response');
}

function parseSignedPreKey(v: unknown): SignedPreKeyWire {
  if (!isRec(v) || !isU32(v['id']) || !isB64(v['publicKey']) || !isB64(v['signature'])) return bad();
  return { id: v['id'], publicKey: v['publicKey'], signature: v['signature'] };
}

function parseDeviceList(v: unknown): SignedDeviceListWire {
  if (
    !isRec(v) ||
    typeof v['username'] !== 'string' ||
    !isUint(v['version']) ||
    !Array.isArray(v['deviceIds']) ||
    !v['deviceIds'].every(isU32) ||
    !isB64(v['signature'])
  ) {
    return bad();
  }
  return { username: v['username'], version: v['version'], deviceIds: [...(v['deviceIds'] as number[])], signature: v['signature'] };
}

function parseBundleDevice(v: unknown): BundleDeviceWire {
  if (!isRec(v) || !isU32(v['deviceId'])) return bad();
  const signedPreKey = parseSignedPreKey(v['signedPreKey']);
  const otp = v['oneTimePreKey'];
  if (otp === undefined) return { deviceId: v['deviceId'], signedPreKey };
  if (!isRec(otp) || !isU32(otp['id']) || !isB64(otp['publicKey'])) return bad();
  return { deviceId: v['deviceId'], signedPreKey, oneTimePreKey: { id: otp['id'], publicKey: otp['publicKey'] } };
}

function parseBundle(v: unknown): BundleResponse {
  if (!isRec(v) || !isB64(v['identityKey']) || !Array.isArray(v['devices'])) return bad();
  return {
    identityKey: v['identityKey'],
    deviceList: parseDeviceList(v['deviceList']),
    devices: v['devices'].map(parseBundleDevice),
  };
}

function parseIdentity(username: string): (v: unknown) => IdentityResponse {
  return (v) => {
    // Exactly these fields, a 32-byte key and the list of the name asked for: a lookup is never trusted for another name.
    if (!isRec(v) || Object.keys(v).length !== 2) return bad();
    b64Of(v['identityKey'], LIMITS.keyBytes);
    const list = v['deviceList'];
    if (!isRec(list) || Object.keys(list).length !== 4) return bad();
    const deviceList = parseDeviceList(list);
    if (deviceList.username !== username) return bad();
    return { identityKey: v['identityKey'] as string, deviceList };
  };
}

function parseDevices(v: unknown): DevicesResponse {
  if (!isRec(v) || !Array.isArray(v['devices']) || !isUint(v['deviceListVersion'])) return bad();
  const devices = v['devices'].map((d: unknown) => {
    if (!isRec(d) || !isU32(d['id']) || !isUint(d['createdAt'])) return bad();
    return { id: d['id'], createdAt: d['createdAt'] };
  });
  const list = v['deviceList'];
  return {
    devices,
    deviceList: list === null ? null : parseDeviceList(list),
    deviceListVersion: v['deviceListVersion'],
  };
}

function parseSession(v: unknown): SessionResponse {
  // A token is 32 random bytes as canonical base64url; anything else could corrupt the Authorization header.
  if (!isRec(v) || !isB64(v['token']) || decodeB64(v['token'])?.length !== 32 || !isU32(v['deviceId'])) return bad();
  return { token: v['token'], deviceId: v['deviceId'] };
}

function parseChallenge(v: unknown): SignupChallengeResponse {
  if (!isRec(v) || !isStr(v['challenge']) || !isUint(v['difficultyBits']) || !isUint(v['expiresAt'])) return bad();
  return { challenge: v['challenge'], difficultyBits: v['difficultyBits'], expiresAt: v['expiresAt'] };
}

function parseCreateAccount(v: unknown): CreateAccountResponse {
  if (!isRec(v)) return bad();
  const t = v['totp'];
  if (!isRec(t) || !isStr(t['secret']) || !isStr(t['otpauthUri'])) return bad();
  return { totp: { secret: t['secret'], otpauthUri: t['otpauthUri'] } };
}

function parseField(field: string): (v: unknown) => number {
  return (v) => {
    if (!isRec(v) || !isUint(v[field])) return bad();
    return v[field];
  };
}

function parseSalt(v: unknown): Bytes {
  if (!isRec(v)) return bad();
  return decodeB64(v['salt']) ?? bad();
}

function b64Of(v: unknown, length?: number): Bytes {
  const b = decodeB64(v);
  if (b === undefined || (length !== undefined && b.length !== length)) return bad();
  return b;
}

function parseBackup(v: unknown): { backup: Bytes; version: number } {
  if (!isRec(v) || !isUint(v['version'])) return bad();
  const backup = b64Of(v['backup']);
  if (backup.length > LIMITS.maxBackupBytes) return bad();
  return { backup, version: v['version'] };
}

function parseRecoveryStart(v: unknown): RecoveryStartResponse {
  if (!isRec(v)) return bad();
  const t = v['totp'];
  if (
    !isRec(t) ||
    !isStr(t['secret']) ||
    !isStr(t['otpauthUri']) ||
    !isB64(v['backup']) ||
    v['backup'].length > Math.ceil((LIMITS.maxBackupBytes * 4) / 3) ||
    !isUint(v['backupVersion']) ||
    !isUint(v['deviceListVersion']) ||
    !isU32(v['nextDeviceId'])
  ) {
    return bad();
  }
  return {
    totp: { secret: t['secret'], otpauthUri: t['otpauthUri'] },
    backup: v['backup'],
    backupVersion: v['backupVersion'],
    deviceListVersion: v['deviceListVersion'],
    nextDeviceId: v['nextDeviceId'],
  };
}

function parseLinkRequests(v: unknown): LinkRequestsResponse {
  if (!isRec(v) || !Array.isArray(v['requests']) || v['requests'].length > LIMITS.maxOpenLinkRequests) return bad();
  return {
    requests: v['requests'].map((r: unknown) => {
      if (!isRec(r) || !isU32(r['deviceId']) || !isUint(r['createdAt'])) return bad();
      b64Of(r['publicKey'], LIMITS.keyBytes);
      b64Of(r['mac'], LIMITS.keyBytes);
      return { deviceId: r['deviceId'], publicKey: r['publicKey'] as string, mac: r['mac'] as string, createdAt: r['createdAt'] };
    }),
  };
}

function parseLinkBundle(v: unknown): Bytes {
  if (!isRec(v)) return bad();
  const b = b64Of(v['bundle']);
  if (b.length === 0 || b.length > LIMITS.maxLinkBundleBytes) return bad();
  return b;
}

// ---- error mapping -----------------------------------------------------------------------

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.keys(ERROR_STATUS));

function serverCode(body: unknown): ErrorCode | undefined {
  if (!isRec(body)) return undefined;
  const code = body['error'];
  return typeof code === 'string' && KNOWN_CODES.has(code) ? (code as ErrorCode) : undefined;
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

function sendOutcome(res: TransportResponse): SendOutcome {
  const s = res.status;
  // The send answers exactly `204` (docs/protocol.md §8.2). Any other success status is not an answer this
  // protocol gives, so it proves nothing: the message stays queued and the stored bytes go again (the recipient
  // drops a duplicate), where taking it as delivered could lose the message.
  if (s === 204) return { kind: 'ok' };
  if (isSuccess(s)) return { kind: 'server' };
  const code = serverCode(res.body);
  if (s === 401) return { kind: 'unauthorized' };
  if (s === 404) return { kind: 'not_found' };
  if (s === 409 && code === 'stale_device_list') return { kind: 'stale' };
  if (s === 429) {
    if (code === 'queue_full') return { kind: 'queue_full' };
    return { kind: 'rate_limited', retryAfterSeconds: res.retryAfterSeconds ?? 1 };
  }
  if (s === 503 && code === 'busy') return { kind: 'busy' };
  if (s >= 500) return { kind: 'server' };
  return { kind: 'rejected', status: s };
}

// ---- client ------------------------------------------------------------------------------

export class Api {
  constructor(
    private readonly transport: Transport,
    private readonly getToken: () => Promise<string | null>,
    private readonly onUnauthorized: () => void,
  ) {}

  /** The same transport with a fixed token, for calls made before that token is stored. */
  forToken(token: string): Api {
    return new Api(this.transport, async () => token, this.onUnauthorized);
  }

  challenge(): Promise<SignupChallengeResponse> {
    return this.call({ method: 'GET', path: '/v1/signup/challenge' }, false, parseChallenge);
  }

  createAccount(req: CreateAccountRequest): Promise<CreateAccountResponse> {
    return this.call({ method: 'POST', path: '/v1/accounts', body: req }, false, parseCreateAccount);
  }

  confirmAccount(req: ConfirmAccountRequest): Promise<SessionResponse> {
    return this.call({ method: 'POST', path: '/v1/accounts/confirm', body: req }, false, parseSession);
  }

  salt(username: string): Promise<Bytes> {
    return this.call({ method: 'POST', path: '/v1/auth/salt', body: { username } }, false, parseSalt);
  }

  login(req: LoginRequest): Promise<SessionResponse> {
    return this.call({ method: 'POST', path: '/v1/login', body: req }, false, parseSession);
  }

  devices(): Promise<DevicesResponse> {
    return this.call({ method: 'GET', path: '/v1/devices' }, true, parseDevices);
  }

  async deleteDevice(id: number): Promise<void> {
    await this.call({ method: 'DELETE', path: `/v1/devices/${encodeURIComponent(String(id))}` }, true, () => undefined);
  }

  putDeviceList(list: SignedDeviceListWire): Promise<number> {
    return this.call({ method: 'PUT', path: '/v1/device-list', body: list }, true, parseField('version'));
  }

  putKeys(req: PutKeysRequest): Promise<number> {
    return this.call({ method: 'PUT', path: '/v1/keys', body: req }, true, parseField('oneTimePreKeys'));
  }

  keyCount(): Promise<number> {
    return this.call({ method: 'GET', path: '/v1/keys/count' }, true, parseField('oneTimePreKeys'));
  }

  bundle(username: string): Promise<BundleResponse> {
    return this.call({ method: 'GET', path: `/v1/bundles/${encodeURIComponent(username)}` }, true, parseBundle, (res) =>
      res.status === 404 ? new OrbitError('unknown_recipient') : undefined,
    );
  }

  async putDeliveryToken(token: Bytes): Promise<void> {
    await this.call({ method: 'PUT', path: '/v1/account/delivery-token', body: { token: toB64(token) } }, true, () => undefined);
  }

  identity(username: string): Promise<IdentityResponse> {
    return this.call(
      { method: 'GET', path: `/v1/identity/${encodeURIComponent(username)}` },
      true,
      parseIdentity(username),
      (res) => (res.status === 404 ? new OrbitError('not_found') : undefined),
    );
  }

  /** No Authorization header and no `onUnauthorized`: a sealed call is gated by the delivery token alone. */
  async sealedBundle(username: string, token: Bytes): Promise<SealedBundleResult> {
    try {
      return await this.call(
        this.sealedRequest({ method: 'GET', path: `/v1/sealed/bundles/${encodeURIComponent(username)}` }, token),
        false,
        parseBundle,
        (res) =>
          res.status === 401
            ? new OrbitError(serverCode(res.body) === 'bad_delivery_token' ? 'bad_delivery_token' : 'invalid_credentials')
            : res.status === 404
              ? new OrbitError('unknown_recipient')
              : undefined,
      );
    } catch (e) {
      if (e instanceof OrbitError && e.code === 'bad_delivery_token') return { kind: 'bad_delivery_token' };
      // The mapping above is the only source of `invalid_credentials` here: sealed calls send no session.
      if (e instanceof OrbitError && e.code === 'invalid_credentials') return { kind: 'rejected', status: 401 };
      throw e;
    }
  }

  getBackup(): Promise<{ backup: Bytes; version: number }> {
    return this.call({ method: 'GET', path: '/v1/backup' }, true, parseBackup);
  }

  putBackup(box: Bytes, baseVersion: number): Promise<number> {
    return this.call({ method: 'PUT', path: '/v1/backup', body: { backup: toB64(box), baseVersion } }, true, parseField('version'));
  }

  putRecovery(req: PutRecoveryRequest): Promise<number> {
    return this.call({ method: 'PUT', path: '/v1/recovery', body: req }, true, parseField('version'));
  }

  recoveryStart(req: RecoveryStartRequest): Promise<RecoveryStartResponse> {
    return this.call({ method: 'POST', path: '/v1/recovery/start', body: req }, false, parseRecoveryStart);
  }

  recoveryFinish(req: RecoveryFinishRequest): Promise<SessionResponse> {
    return this.call({ method: 'POST', path: '/v1/recovery/finish', body: req }, false, parseSession);
  }

  async postLinkRequest(req: LinkRequestWire): Promise<void> {
    await this.call({ method: 'POST', path: '/v1/link/requests', body: req }, true, () => undefined);
  }

  linkRequests(): Promise<LinkRequestsResponse> {
    return this.call({ method: 'GET', path: '/v1/link/requests' }, true, parseLinkRequests);
  }

  async putLinkBundle(deviceId: number, bundle: Bytes): Promise<void> {
    await this.call(
      { method: 'PUT', path: `/v1/link/requests/${encodeURIComponent(String(deviceId))}/bundle`, body: { bundle: toB64(bundle) } },
      true,
      () => undefined,
      (res) => (res.status === 404 ? new OrbitError('link_not_found') : undefined),
    );
  }

  /** `null` when no bundle has been put for this device (404). */
  async linkBundle(): Promise<Bytes | null> {
    try {
      return await this.call({ method: 'GET', path: '/v1/link/bundle' }, true, parseLinkBundle, (res) =>
        res.status === 404 ? new OrbitError('link_not_found') : undefined,
      );
    } catch (e) {
      if (e instanceof OrbitError && e.code === 'link_not_found') return null;
      throw e;
    }
  }

  /** Stores `ciphertext` as a blob and returns its id. */
  uploadBlob(ciphertext: Uint8Array): Promise<string> {
    return this.call({ method: 'POST', path: '/v1/blobs', bytes: ciphertext }, true, (v) => {
      if (!isRec(v) || Object.keys(v).length !== 1 || typeof v['id'] !== 'string' || !BLOB_ID.test(v['id'])) return bad();
      return v['id'];
    });
  }

  /** The blob's bytes, or `null` when it does not exist (any more). Sends no token. */
  async downloadBlob(id: string): Promise<Uint8Array | null> {
    if (!BLOB_ID.test(id)) throw new OrbitError('bad_response');
    try {
      return await this.call({ method: 'GET', path: `/v1/blobs/${id}`, expect: 'bytes', maxBytes: LIMITS.maxBlobBytes }, false, (v) => {
        if (!(v instanceof Uint8Array)) return bad();
        return v;
      }, (res) => (res.status === 404 ? new OrbitError('not_found') : undefined));
    } catch (e) {
      if (e instanceof OrbitError && e.code === 'not_found') return null;
      throw e;
    }
  }

  /** Never throws. */
  async send(username: string, req: SendMessagesRequest): Promise<SendOutcome> {
    let token: string | null;
    try {
      token = await this.getToken();
    } catch {
      // A local store failure is transient and the send is retried later, like a lost connection.
      return { kind: 'network' };
    }
    let res: TransportResponse;
    try {
      res = await this.transport.request(this.withToken({ method: 'POST', path: `/v1/messages/${encodeURIComponent(username)}`, body: req }, token));
    } catch {
      return { kind: 'network' };
    }
    if (res.status === 401 && token !== null) this.notifyUnauthorized();
    return sendOutcome(res);
  }

  /** Never throws. No Authorization header and no `onUnauthorized`. */
  async sealedSend(username: string, token: Bytes, req: SendMessagesRequest): Promise<SealedSendOutcome> {
    let res: TransportResponse;
    try {
      res = await this.transport.request(
        this.sealedRequest({ method: 'POST', path: `/v1/sealed/messages/${encodeURIComponent(username)}`, body: req }, token),
      );
    } catch {
      return { kind: 'network' };
    }
    if (res.status === 401) return serverCode(res.body) === 'bad_delivery_token' ? { kind: 'bad_delivery_token' } : { kind: 'rejected', status: 401 };
    return sendOutcome(res);
  }

  private sealedRequest(req: TransportRequest, token: Bytes): TransportRequest {
    return { ...req, headers: { [DELIVERY_TOKEN_HEADER]: toB64(token) } };
  }

  private withToken(req: TransportRequest, token: string | null): TransportRequest {
    return token === null ? req : { ...req, token };
  }

  private notifyUnauthorized(): void {
    try {
      this.onUnauthorized();
    } catch {
      // A faulty handler must not change the outcome of the call.
    }
  }

  private async call<T>(
    req: TransportRequest,
    authenticated: boolean,
    parse: (body: unknown) => T,
    special?: (res: TransportResponse) => OrbitError | undefined,
  ): Promise<T> {
    let token: string | null = null;
    if (authenticated) {
      try {
        token = await this.getToken();
      } catch {
        throw new OrbitError('invalid_state');
      }
    }
    let res: TransportResponse;
    try {
      res = await this.transport.request(this.withToken(req, token));
    } catch {
      throw new OrbitError('network');
    }
    if (res.status === 401 && token !== null) this.notifyUnauthorized();
    if (isSuccess(res.status)) return parse(res.body);
    const mapped = special?.(res);
    if (mapped) throw mapped;
    const code = serverCode(res.body);
    if (code === undefined) throw new OrbitError('bad_response');
    throw new OrbitError(code, res.retryAfterSeconds);
  }
}
