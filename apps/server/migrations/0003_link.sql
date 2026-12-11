CREATE TABLE link_requests (
  account_id uuid NOT NULL,
  device_id int NOT NULL,
  public_key bytea NOT NULL,
  mac bytea NOT NULL,
  bundle bytea,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  PRIMARY KEY (account_id, device_id),
  FOREIGN KEY (account_id, device_id) REFERENCES devices (account_id, id) ON DELETE CASCADE
);

CREATE INDEX link_requests_expires_idx ON link_requests (expires_at);
