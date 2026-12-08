CREATE TABLE IF NOT EXISTS goodspeech_cue_requests (
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  completed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (organization_id, user_id, request_key)
);

ALTER TABLE goodspeech_cue_requests
  ADD COLUMN IF NOT EXISTS replay_audio bytea,
  ADD COLUMN IF NOT EXISTS replay_until timestamptz;

CREATE INDEX IF NOT EXISTS goodspeech_cue_replay_expiry_idx
  ON goodspeech_cue_requests (replay_until) WHERE replay_until IS NOT NULL;
