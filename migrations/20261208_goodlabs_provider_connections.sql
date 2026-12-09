CREATE TABLE IF NOT EXISTS goodlabs_provider_connections (
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'anthropic', 'vast')),
  credential TEXT NOT NULL,
  catalog JSONB NOT NULL,
  PRIMARY KEY (owner_user_id, provider)
);
