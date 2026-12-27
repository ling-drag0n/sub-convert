-- SQLite 不支持删除内联 UNIQUE，迁移器在一个事务中重建；不修改原任务内容。
CREATE TABLE app_jobs_profile_v3 (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  view TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(view)),
  selection TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(selection))
) STRICT;

INSERT INTO app_jobs_profile_v3
  (id,scope,email,status,created_at,updated_at,payload,view,selection)
SELECT id,scope,email,status,created_at,updated_at,payload,view,selection FROM app_jobs;

DROP TABLE app_jobs;
ALTER TABLE app_jobs_profile_v3 RENAME TO app_jobs;

CREATE UNIQUE INDEX app_jobs_scope_email_profile_key
  ON app_jobs (scope,email,COALESCE(NULLIF(lower(trim(view ->> 'authorizationProfile')),''),'codex'));
CREATE INDEX app_jobs_scope_updated_idx ON app_jobs (scope,updated_at DESC,id);
CREATE INDEX app_jobs_scope_status_idx ON app_jobs (scope,status,updated_at DESC);
CREATE INDEX app_jobs_email_idx ON app_jobs (email,status,updated_at DESC);
CREATE INDEX app_jobs_updated_idx ON app_jobs (updated_at DESC,id DESC);
CREATE INDEX app_jobs_status_updated_idx ON app_jobs (status,updated_at DESC,id DESC);
