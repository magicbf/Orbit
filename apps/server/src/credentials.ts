import { equal, randomBytes, type Bytes } from '@orbit/crypto';
import type { PasswordHasher } from './hasher';

export interface VerifierRow {
  password_verifier: Bytes;
  kdf_salt: Bytes;
  kdf_ops: number;
  kdf_mem: number;
}

export interface KdfParams {
  opsLimit: number;
  memLimitBytes: number;
}

export class Credentials {
  /** Fixed per instance. An unknown account is checked against it, so it costs one hash too. */
  private readonly dummy: VerifierRow;

  constructor(
    private readonly hasher: PasswordHasher,
    private readonly params: KdfParams,
  ) {
    this.dummy = {
      password_verifier: randomBytes(32),
      kdf_salt: randomBytes(16),
      kdf_ops: params.opsLimit,
      kdf_mem: params.memLimitBytes,
    };
  }

  async makeVerifier(authKey: Bytes): Promise<VerifierRow> {
    const kdf_salt = randomBytes(16);
    const password_verifier = await this.hasher.hash(
      authKey,
      kdf_salt,
      this.params.opsLimit,
      this.params.memLimitBytes,
    );
    return {
      password_verifier,
      kdf_salt,
      kdf_ops: this.params.opsLimit,
      kdf_mem: this.params.memLimitBytes,
    };
  }

  /** One hash whether or not the account exists; `null` (unknown account) is always false. */
  async check(row: VerifierRow | null, authKey: Bytes): Promise<boolean> {
    const target = row ?? this.dummy;
    const computed = await this.hasher.hash(authKey, target.kdf_salt, target.kdf_ops, target.kdf_mem);
    const matches = equal(computed, target.password_verifier);
    return row !== null && matches;
  }
}
