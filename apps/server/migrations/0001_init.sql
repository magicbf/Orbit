CREATE TABLE accounts (
  id uuid PRIMARY KEY,
  username text NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('pending', 'active')),
  pending_expires_at bigint,
  salt bytea NOT NULL,
  password_verifier bytea NOT NULL,
  kdf_salt bytea NOT NULL,
  kdf_ops int NOT NULL,
  kdf_mem int NOT NULL,
  recovery_verifier bytea NOT NULL,
  identity_key bytea NOT NULL,
  totp_secret_enc bytea NOT NULL,
  pending_totp_secret_enc bytea,
  last_totp_step bigint NOT NULL DEFAULT 0,
  backup bytea,
  backup_version bigint NOT NULL DEFAULT 0,
  device_list_version bigint NOT NULL DEFAULT 0,
  device_list_ids int[] NOT NULL DEFAULT '{}',
  device_list_signature bytea,
  next_device_id int NOT NULL DEFAULT 1,
  created_at bigint NOT NULL
);

CREATE TABLE devices (
  account_id uuid REFERENCES accounts ON DELETE CASCADE,
  id int,
  token_hash bytea NOT NULL UNIQUE,
  signed_prekey_id bigint,
  signed_prekey bytea,
  signed_prekey_signature bytea,
  created_at bigint NOT NULL,
  PRIMARY KEY (account_id, id)
);

CREATE TABLE one_time_prekeys (
  account_id uuid,
  device_id int,
  id bigint,
  public_key bytea NOT NULL,
  PRIMARY KEY (account_id, device_id, id),
  FOREIGN KEY (account_id, device_id) REFERENCES devices ON DELETE CASCADE
);

CREATE TABLE retired_usernames (
  name_hmac bytea PRIMARY KEY,
  retired_at bigint NOT NULL
);
