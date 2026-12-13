-- Encrypted photo blobs live in the blob store; this table only says which exist and until when.
-- No account, no address: nothing here can name the uploader.
CREATE TABLE blobs (
  id text PRIMARY KEY,
  size integer NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX blobs_expires_idx ON blobs (expires_at);
