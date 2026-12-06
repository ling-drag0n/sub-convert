CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE app_admin (
  id TEXT PRIMARY KEY CHECK (id = 'admin'),
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE access_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  modules TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(modules)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  expires_at TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK (max_concurrency > 0),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX access_keys_expiry_idx ON access_keys (expires_at);

CREATE TABLE app_sessions (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('guest','key','admin')),
  subject_id TEXT,
  scope TEXT NOT NULL,
  csrf TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  key_revision INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX app_sessions_expiry_idx ON app_sessions (expires_at);
CREATE INDEX app_sessions_scope_idx ON app_sessions (scope);

CREATE TABLE app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
  secret TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE app_integration_state (
  name TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE app_credentials (
  scope TEXT NOT NULL,
  email TEXT NOT NULL,
  sealed TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (scope,email)
) STRICT;

CREATE TABLE app_jobs (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  view TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(view)),
  selection TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(selection)),
  UNIQUE (scope,email)
) STRICT;
CREATE INDEX app_jobs_scope_updated_idx ON app_jobs (scope,updated_at DESC,id);
CREATE INDEX app_jobs_scope_status_idx ON app_jobs (scope,status,updated_at DESC);
CREATE INDEX app_jobs_email_idx ON app_jobs (email,status,updated_at DESC);

CREATE TABLE app_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail))
) STRICT;

INSERT INTO schema_migrations (version) VALUES (1);
