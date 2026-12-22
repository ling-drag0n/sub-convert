import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { normalizeAuthorizationMode } from "../shared/authorization-mode.mjs";
import { createJobFactory } from "../src/console/application/job-factory.mjs";
import { selectionJob } from "../src/console/domain/job-view.mjs";

const principal = { scope: "key:fixture", kind: "key" };

test("Web 任务工厂使用独立输出文件并保持 Web 授权模式", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-auth-mode-"));
  try {
    const jobs = new Map();
    const factory = createJobFactory({
      jobs,
      outputRoot: root,
      jobRepository: {
        ensureJobDirectory: async (id) => fs.mkdir(path.join(root, id), { recursive: true }),
        removeJobDirectory: async (id) => fs.rm(path.join(root, id), { recursive: true, force: true }),
      },
      fileNames: {
        loginCheckpoint: "login-checkpoint.json",
        totpSetupResult: "totp-setup-result.json",
        passwordAddResult: "password-add-result.json",
      },
      normalizeLoginCredentials: (value) => ({
        loginMode: "manual",
        mailApiUrl: value.mailApiUrl || "",
        mailRequestBody: value.mailRequestBody || "",
        password: value.password || "",
        totpSecret: value.totpSecret || "",
      }),
      persistNewJob: async () => {},
      newSmsState: () => ({}),
      beginAuthorizationAutomationAttempt: () => {},
      scheduleQueuedJobs: () => {},
      createId: () => "web-job",
      now: () => "2026-12-14T00:00:00.000Z",
    });

    const job = await factory.create("web@example.test", {}, null, principal, undefined, {
      authorizationMode: "web",
    });
    assert.equal(job.authorizationMode, "web");
    assert.match(job.outputPath, /chatgpt-web-session\.json$/);
    assert.equal(job.resultAuthorizationMode, null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Web 任务公共能力不暴露 OAuth 刷新和账号设置操作", () => {
  const job = {
    id: "web-job",
    email: "web@example.test",
    status: "completed",
    authorizationMode: "web",
    resultAuthorizationMode: "web",
    resultSaved: true,
    workspaces: [],
  };
  const view = selectionJob(job);
  assert.equal(view.authorizationMode, "web");
  assert.equal(view.resultAuthorizationMode, "web");
  assert.equal(view.canRegenerate, false);
  assert.equal(view.canSetupTotp, false);
  assert.equal(view.canAddPassword, false);
  assert.equal(selectionJob({ ...job, authorizationMode: "oauth" }).canRegenerate, false);
});

test("授权方式归一化默认 OAuth，Web 为唯一非 OAuth 模式", () => {
  assert.equal(normalizeAuthorizationMode(), "oauth");
  assert.equal(normalizeAuthorizationMode("WEB"), "web");
  assert.throws(() => normalizeAuthorizationMode("session"), {
    code: "invalid_authorization_mode",
  });
});
