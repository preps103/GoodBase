CREATE TABLE IF NOT EXISTS goodspeech_cue_requests (
  organization_id text NOT NULL,
  user_id uuid NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  completed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (organization_id, user_id, request_key)
);
