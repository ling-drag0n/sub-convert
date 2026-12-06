CREATE TABLE IF NOT EXISTS schema_migrations (
  version integer PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_admin (
  id text PRIMARY KEY CHECK (id = 'admin'),
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS access_keys (
  id text PRIMARY KEY,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  modules text[] NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  revoked boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  max_concurrency integer NOT NULL DEFAULT 2 CHECK (max_concurrency > 0),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS access_keys_expiry_idx ON access_keys (expires_at);

CREATE TABLE IF NOT EXISTS app_sessions (
  token_hash text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('guest', 'key', 'admin')),
  subject_id text,
  scope text NOT NULL,
  csrf text NOT NULL,
  expires_at timestamptz NOT NULL,
  key_revision integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_sessions_expiry_idx ON app_sessions (expires_at);
CREATE INDEX IF NOT EXISTS app_sessions_scope_idx ON app_sessions (scope);

CREATE TABLE IF NOT EXISTS app_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  secret text,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_integration_state (
  name text PRIMARY KEY,
  sealed text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_credentials (
  scope text NOT NULL,
  email text NOT NULL,
  sealed text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, email)
);

CREATE TABLE IF NOT EXISTS app_jobs (
  id text PRIMARY KEY,
  scope text NOT NULL,
  email text NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  payload text NOT NULL,
  view jsonb NOT NULL DEFAULT '{}'::jsonb,
  selection jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (scope, email)
);
CREATE INDEX IF NOT EXISTS app_jobs_scope_updated_idx ON app_jobs (scope, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS app_jobs_scope_status_idx ON app_jobs (scope, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS app_jobs_email_idx ON app_jobs (email, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS app_audit (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);

INSERT INTO schema_migrations (version) VALUES (1)
ON CONFLICT (version) DO NOTHING;
