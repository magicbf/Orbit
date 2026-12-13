import { LIMITS, USERNAME_PATTERN } from './constants';

const B64URL = '^[A-Za-z0-9_-]+$';

/** Length of the unpadded base64url encoding of `bytes` bytes. */
const encodedLength = (bytes: number): number => Math.ceil((bytes * 4) / 3);

/** Fixed-size base64url field. */
const b64 = (bytes: number) => ({
  type: 'string',
  pattern: B64URL,
  minLength: encodedLength(bytes),
  maxLength: encodedLength(bytes),
}) as const;

/** Variable-size base64url field of at most `bytes` bytes. */
const b64Max = (bytes: number) => ({
  type: 'string',
  pattern: B64URL,
  maxLength: encodedLength(bytes),
}) as const;

const salt = b64(LIMITS.saltBytes);
const key = b64(LIMITS.keyBytes);
const signature = b64(LIMITS.signatureBytes);
const backup = b64Max(LIMITS.maxBackupBytes);
const envelope = b64Max(LIMITS.maxEnvelopeBytes);
const linkBundle = b64Max(LIMITS.maxLinkBundleBytes);
const code = { type: 'string', pattern: `^[0-9]{${LIMITS.totpDigits}}$` } as const;
const U32_MAX = 4294967295;
const id = { type: 'integer', minimum: 0, maximum: U32_MAX } as const;
const oneTimeId = { type: 'integer', minimum: 1, maximum: U32_MAX } as const;
const version = { type: 'integer', minimum: 0 } as const;
const username = { type: 'string', maxLength: 255 } as const;

const signedPreKey = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'publicKey', 'signature'],
  properties: { id, publicKey: key, signature },
} as const;

const oneTimePreKeys = {
  type: 'array',
  maxItems: LIMITS.maxOneTimePreKeysPerRequest,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'publicKey'],
    properties: { id: oneTimeId, publicKey: key },
  },
} as const;

const signedDeviceList = {
  type: 'object',
  additionalProperties: false,
  required: ['username', 'version', 'deviceIds', 'signature'],
  properties: {
    username,
    version,
    deviceIds: { type: 'array', maxItems: LIMITS.maxDevices, items: id },
    signature,
  },
} as const;

export const schemas = {
  createAccount: {
    type: 'object',
    additionalProperties: false,
    required: ['username', 'salt', 'authKey', 'recoveryAuthKey', 'identityKey', 'pow'],
    properties: {
      username: { type: 'string', pattern: USERNAME_PATTERN.source },
      salt,
      authKey: key,
      recoveryAuthKey: key,
      identityKey: key,
      pow: {
        type: 'object',
        additionalProperties: false,
        required: ['challenge', 'nonce'],
        properties: {
          challenge: { type: 'string', minLength: 1, maxLength: 512 },
          nonce: { type: 'integer', minimum: 0 },
        },
      },
    },
  },
  confirmAccount: {
    type: 'object',
    additionalProperties: false,
    required: ['username', 'authKey', 'code', 'signedPreKey', 'oneTimePreKeys', 'signedDeviceList', 'backup'],
    properties: { username, authKey: key, code, signedPreKey, oneTimePreKeys, signedDeviceList, backup },
  },
  salt: {
    type: 'object',
    additionalProperties: false,
    required: ['username'],
    properties: { username },
  },
  login: {
    type: 'object',
    additionalProperties: false,
    required: ['username', 'authKey', 'code'],
    properties: { username, authKey: key, code },
  },
  putDeviceList: signedDeviceList,
  putKeys: {
    type: 'object',
    additionalProperties: false,
    properties: { signedPreKey, oneTimePreKeys },
  },
  putDeliveryToken: {
    type: 'object',
    additionalProperties: false,
    required: ['token'],
    properties: { token: b64(LIMITS.deliveryTokenBytes) },
  },
  putBackup: {
    type: 'object',
    additionalProperties: false,
    required: ['backup', 'baseVersion'],
    properties: { backup, baseVersion: version },
  },
  putPassword: {
    type: 'object',
    additionalProperties: false,
    required: ['currentAuthKey', 'newSalt', 'newAuthKey'],
    properties: { currentAuthKey: key, newSalt: salt, newAuthKey: key },
  },
  putRecovery: {
    type: 'object',
    additionalProperties: false,
    required: ['currentAuthKey', 'newRecoveryAuthKey', 'backup', 'baseVersion'],
    properties: { currentAuthKey: key, newRecoveryAuthKey: key, backup, baseVersion: version },
  },
  postLinkRequest: {
    type: 'object',
    additionalProperties: false,
    required: ['publicKey', 'mac'],
    properties: { publicKey: key, mac: key },
  },
  putLinkBundle: {
    type: 'object',
    additionalProperties: false,
    required: ['bundle'],
    properties: { bundle: linkBundle },
  },
  recoveryStart: {
    type: 'object',
    additionalProperties: false,
    required: ['username', 'recoveryAuthKey'],
    properties: { username, recoveryAuthKey: key },
  },
  recoveryFinish: {
    type: 'object',
    additionalProperties: false,
    required: [
      'username', 'recoveryAuthKey', 'newSalt', 'newAuthKey', 'code', 'signedPreKey',
      'oneTimePreKeys', 'signedDeviceList', 'backup', 'backupBaseVersion',
    ],
    properties: {
      username,
      recoveryAuthKey: key,
      newSalt: salt,
      newAuthKey: key,
      code,
      signedPreKey,
      oneTimePreKeys,
      signedDeviceList,
      backup,
      backupBaseVersion: version,
    },
  },
  sendMessages: {
    type: 'object',
    additionalProperties: false,
    required: ['deviceListVersion', 'messages'],
    properties: {
      deviceListVersion: version,
      ephemeral: { const: true },
      messages: {
        type: 'array',
        maxItems: LIMITS.maxMessagesPerSend,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['deviceId', 'envelope'],
          properties: { deviceId: id, envelope },
        },
      },
    },
  },
  deleteAccount: {
    type: 'object',
    additionalProperties: false,
    required: ['authKey', 'code'],
    properties: { authKey: key, code },
  },
} as const;
