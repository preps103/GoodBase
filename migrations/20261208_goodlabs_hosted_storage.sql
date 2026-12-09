CREATE TABLE IF NOT EXISTS goodlabs_hosted_assets (
  id UUID PRIMARY KEY,
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  upload_key UUID NOT NULL,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 180),
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 33554432),
  checksum CHAR(64) NOT NULL,
  content BYTEA NOT NULL CHECK (octet_length(content) = size_bytes),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_user_id, upload_key)
);
CREATE INDEX IF NOT EXISTS goodlabs_hosted_assets_owner_recent
  ON goodlabs_hosted_assets (owner_user_id, created_at DESC, id DESC);
