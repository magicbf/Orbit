-- Typing signals are stored for seconds only; a flag lets a short sweep delete them without scanning the whole queue.
ALTER TABLE envelopes ADD COLUMN ephemeral boolean NOT NULL DEFAULT false;
CREATE INDEX envelopes_ephemeral_expires_idx ON envelopes (expires_at) WHERE ephemeral;
