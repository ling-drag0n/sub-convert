CREATE INDEX IF NOT EXISTS app_jobs_updated_idx
  ON app_jobs (updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS app_jobs_status_updated_idx
  ON app_jobs (status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS app_audit_at_idx
  ON app_audit (at DESC, id DESC);
CREATE INDEX IF NOT EXISTS app_audit_action_at_idx
  ON app_audit (action, at DESC, id DESC);
