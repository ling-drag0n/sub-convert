-- 授权任务按 profile 隔离；账号密码/TOTP 继续使用 app_credentials 的既有账号键。
-- 旧任务缺少 profile 时视为 Codex，密文、任务 ID 和发布路径均不改写。
ALTER TABLE app_jobs DROP CONSTRAINT app_jobs_scope_email_key;

CREATE UNIQUE INDEX app_jobs_scope_email_profile_key
  ON app_jobs (scope, email, (COALESCE(NULLIF(lower(trim(view ->> 'authorizationProfile')), ''), 'codex')));
