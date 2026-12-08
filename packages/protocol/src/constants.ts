export const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,32}$/;

/** Lowercase form of a valid username, or null when the input is not a valid username. */
export function normalizeUsername(input: unknown): string | null {
  if (typeof input !== 'string' || !USERNAME_PATTERN.test(input)) return null;
  return input.toLowerCase();
}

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
} as const;
