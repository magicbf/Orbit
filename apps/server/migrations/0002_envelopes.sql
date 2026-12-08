CREATE TABLE envelopes (
  id bigserial PRIMARY KEY,
  account_id uuid NOT NULL,
  device_id int NOT NULL,
  body bytea NOT NULL,
  expires_at bigint NOT NULL,
  FOREIGN KEY (account_id, device_id) REFERENCES devices ON DELETE CASCADE
);

CREATE INDEX envelopes_queue_idx ON envelopes (account_id, device_id, id);
