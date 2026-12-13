export const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,32}$/;

/** Lowercase form of a valid username, or null when the input is not a valid username. */
export function normalizeUsername(input: unknown): string | null {
  if (typeof input !== 'string' || !USERNAME_PATTERN.test(input)) return null;
  return input.toLowerCase();
}

/** Header carrying the recipient's delivery token on sealed routes (lowercase, as Node exposes it). */
export const DELIVERY_TOKEN_HEADER = 'orbit-delivery-token';

export const LIMITS = {
  saltBytes: 16,
  keyBytes: 32,
  signatureBytes: 64,
  maxDevices: 64,
  maxOneTimePreKeysPerRequest: 100,
  maxOneTimePreKeysStored: 200,
  minBackupBytes: 41,
  maxBackupBytes: 4194304,
  totpDigits: 6,
  totpPeriodSeconds: 30,
  totpSecretBytes: 20,
  minEnvelopeBytes: 73,
  maxEnvelopeBytes: 65536,
  maxMessagesPerSend: 64,
  maxAckIds: 100,
  envelopeTtlMs: 2592000000,
  ephemeralTtlMs: 10_000,
  maxLinkBundleBytes: 1_048_576,
  linkTtlMs: 600_000,
  maxOpenLinkRequests: 5,
  deliveryTokenBytes: 16,
  maxBlobBytes: 10_485_760,
  blobTtlMs: 2_592_000_000,
} as const;

/** WebSocket close codes. */
export const WS_CLOSE = {
  replaced: 4000,
  revoked: 4001,
  unauthorized: 4002,
  protocol: 4003,
  slowConsumer: 4004,
} as const;
