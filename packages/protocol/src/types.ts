/** All binary fields are base64url strings without padding. */

export interface SignedPreKeyWire { id: number; publicKey: string; signature: string }
export interface OneTimePreKeyWire { id: number; publicKey: string }
export interface SignedDeviceListWire { username: string; version: number; deviceIds: number[]; signature: string }
export interface TotpEnrollment { secret: string; otpauthUri: string }
export interface SignupChallengeResponse { challenge: string; difficultyBits: number; expiresAt: number }
export interface CreateAccountRequest {
  username: string;
  salt: string;
  authKey: string;
  recoveryAuthKey: string;
  identityKey: string;
  pow: { challenge: string; nonce: number };
}
export interface CreateAccountResponse { totp: TotpEnrollment }
export interface ConfirmAccountRequest {
  username: string;
  authKey: string;
  code: string;
  signedPreKey: SignedPreKeyWire;
  oneTimePreKeys: OneTimePreKeyWire[];
  signedDeviceList: SignedDeviceListWire;
  backup: string;
}
export interface SessionResponse { token: string; deviceId: number }
export interface SaltRequest { username: string }
export interface SaltResponse { salt: string }
export interface LoginRequest { username: string; authKey: string; code: string }
export interface DevicesResponse {
  devices: { id: number; createdAt: number }[];
  deviceList: SignedDeviceListWire | null;
  deviceListVersion: number;
}
export interface PutDeviceListResponse { version: number }
export interface PutKeysRequest { signedPreKey?: SignedPreKeyWire; oneTimePreKeys?: OneTimePreKeyWire[] }
export interface KeyCountResponse { oneTimePreKeys: number }
export interface PutBackupRequest { backup: string; baseVersion: number }
export interface BackupResponse { backup: string; version: number }
export interface VersionResponse { version: number }
export interface PutPasswordRequest { currentAuthKey: string; newSalt: string; newAuthKey: string }
export interface PutRecoveryRequest {
  currentAuthKey: string;
  newRecoveryAuthKey: string;
  backup: string;
  baseVersion: number;
}
export interface RecoveryStartRequest { username: string; recoveryAuthKey: string }
export interface RecoveryStartResponse {
  totp: TotpEnrollment;
  backup: string;
  backupVersion: number;
  deviceListVersion: number;
  nextDeviceId: number;
}
export interface RecoveryFinishRequest {
  username: string;
  recoveryAuthKey: string;
  newSalt: string;
  newAuthKey: string;
  code: string;
  signedPreKey: SignedPreKeyWire;
  oneTimePreKeys: OneTimePreKeyWire[];
  signedDeviceList: SignedDeviceListWire;
  backup: string;
  backupBaseVersion: number;
}
export interface DeleteAccountRequest { authKey: string; code: string }

export interface BundleDeviceWire {
  deviceId: number;
  signedPreKey: SignedPreKeyWire;
  oneTimePreKey?: OneTimePreKeyWire;
}
export interface BundleResponse {
  identityKey: string;
  deviceList: SignedDeviceListWire;
  devices: BundleDeviceWire[];
}
export interface SendMessagesRequest {
  deviceListVersion: number;
  messages: { deviceId: number; envelope: string }[];
  ephemeral?: true;
}
export type WsClientFrame = { type: 'auth'; token: string } | { type: 'ack'; ids: number[] };
export type WsServerFrame =
  | { type: 'ready' }
  | { type: 'envelope'; id: number; envelope: string }
  | { type: 'queue_empty' };

export interface LinkRequestWire { publicKey: string; mac: string }
export interface LinkRequestsResponse {
  requests: { deviceId: number; publicKey: string; mac: string; createdAt: number }[];
}
export interface PutLinkBundleRequest { bundle: string }
export interface LinkBundleResponse { bundle: string }

export interface BlobUploadResponse { id: string }

export interface PutDeliveryTokenRequest { token: string }
export interface IdentityResponse { identityKey: string; deviceList: BundleResponse['deviceList'] }
