import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAuxiliaryJobs } from "../src/console/application/auxiliary-jobs.mjs";
import { createJobLocks } from "../src/console/application/job-locks.mjs";
import { createJobService } from "../src/console/application/job-service.mjs";

test("辅助任务保留检查点并完成密码添加", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-password-"));
  const checkpointPath = path.join(root, "login-checkpoint.json");
  const resultPath = path.join(root, "password-add-result.json");
  await fs.writeFile(checkpointPath, "{}");
  const job = createJob({
    email: "password@example.com",
    status: "resume_available",
    resultSaved: false,
    loginCheckpointAvailable: true,
    checkpointPath,
    passwordAddResultPath: resultPath,
  });
  const calls = [];
  const service = createService(job, {
    saveCredentials: async () => true,
    saveMetadata: async () => calls.push("metadata"),
  });

  await service.startPassword(job);
  assert.equal(job.passwordAddResumesAuthorization, true);
  assert.equal(job.status, "queued");
  assert.equal(job.queuedMode, "password_add");
  assert.equal(job.lastOperationType, "add_password");
  assert.match(job.pendingNewPassword, /./);

  await fs.writeFile(resultPath, JSON.stringify({
    version: 1,
    email: job.email,
    scope: job.scope,
    operation_id: job.operationId,
    password: job.pendingNewPassword,
    added_at: "2026-12-05T01:02:03.000Z",
  }));
  await service.finishPassword(job, 0, null);
  assert.equal(job.status, "resume_available");
  assert.equal(job.hasPasswordCredential, true);
  assert.match(job.password, /./);
  assert.equal(job.passwordAddError, null);
  assert.equal(job.passwordAddedAt, "2026-12-05T01:02:03.000Z");
  await assert.rejects(fs.access(resultPath));
  assert.ok(calls.includes("metadata"));

  await fs.rm(root, { recursive: true, force: true });
});

test("恢复授权时辅助任务保留浏览器环境", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-environment-resume-"));
  const checkpointPath = path.join(root, "login-checkpoint.json");
  await fs.writeFile(checkpointPath, "{}");
  const job = createJob({
    status: "resume_available",
    resultSaved: false,
    loginCheckpointAvailable: true,
    checkpointPath,
    environmentAttemptId: "environment-attempt-1",
    environmentProfileId: "browser-profile-1",
  });
  const service = createService(job, {
    saveCredentials: async () => true,
    saveMetadata: async () => {},
  });

  await service.startPassword(job);

  assert.equal(job.environmentAttemptId, "environment-attempt-1");
  assert.equal(job.environmentProfileId, "browser-profile-1");
  await fs.rm(root, { recursive: true, force: true });
});

test("JobService 组合根向辅助流程转发环境保留选项", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-service-environment-"));
  const checkpointPath = path.join(root, "login-checkpoint.json");
  await fs.writeFile(checkpointPath, "{}");
  const job = createJob({
    scope: "key:service-environment",
    status: "resume_available",
    resultSaved: false,
    loginCheckpointAvailable: true,
    checkpointPath,
    passwordAddResultPath: path.join(root, "password-add-result.json"),
    outputPath: path.join(root, "account.json"),
    runOutputPath: null,
    queueRunId: null,
    queuedMode: null,
    runMode: null,
    runId: null,
    child: null,
    environmentAttemptId: "environment-attempt-service",
    environmentProfileId: "chrome146",
    environmentProxyTemplate: "http://proxy.fixture:8080",
  });
  const jobs = new Map([[job.id, job]]);
  const principal = {
    kind: "key",
    id: "service-environment",
    scope: job.scope,
    modules: ["account_setup"],
    maxConcurrency: 1,
  };
  const persistence = {
    async saveMetadata() {},
    async saveCredentials() {},
    async insert() {},
    async remove() { return 0; },
    async get() { return null; },
    async find() { return null; },
    async query() {
      return {
        jobs: [],
        pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
        stats: { active: 0, queued: 0, completed: 0 },
      };
    },
    async selection() { return { selection: [], nextCursor: null }; },
  };
  const service = createJobService({
    jobs,
    locks: createJobLocks(),
    config: {
      outputRoot: root,
      workspaceRoot: root,
      protocolScript: path.join(root, "protocol-fixture.mjs"),
    },
    repository: {
      async ensureJobDirectory() {},
      async removeJobDirectory() {},
    },
    persistence,
    input: {
      normalizeTotpSecret: (value) => String(value || "").trim(),
      normalizeLoginCredentials: () => ({
        password: "",
        totpSecret: "",
        mailApiUrl: "",
        mailRequestBody: "",
      }),
    },
    mail: {
      stop() {},
      async baseline() {},
      async poll() {},
      getConfig: () => ({}),
      async close() {},
    },
    sms: {
      release() {},
      stop() {},
      async poll() {},
      complete() {},
      async acquire() {},
      async close() {},
    },
    runner: {
      start() {
        throw new Error("paused service must not start protocol runner");
      },
      terminate() {},
    },
    access: {
      require() {},
      requireAdmin() {},
      async checkScope() { return principal; },
      getSettings: () => ({
        limits: {
          protocol: 20,
          network: 20,
          queue: 100,
          keyQueue: 100,
          guestQueue: 5,
          guestConcurrency: 1,
        },
        integrations: { proxyEnabled: false, proxyUrl: "" },
      }),
    },
    fingerprints: { select: async () => "chrome146" },
    isClosing: () => false,
    onSuccess: async () => {},
    onFailure: async () => {},
  });
  t.after(async () => {
    await service.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  await service.forPrincipal(principal).operate(job, "add-password", {});

  assert.equal(job.status, "queued");
  assert.equal(job.queuedMode, "password_add");
  assert.equal(job.environmentAttemptId, "environment-attempt-service");
  assert.equal(job.environmentProfileId, "chrome146");
});

test("已完成任务的辅助任务创建新浏览器环境", async () => {
  const job = createJob({
    status: "completed",
    resultSaved: true,
    environmentAttemptId: "environment-attempt-old",
    environmentProfileId: "browser-profile-old",
  });
  const service = createService(job, {
    saveCredentials: async () => true,
    saveMetadata: async () => {},
  });

  await service.startPassword(job);

  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
});

test("TOTP 激活成功但数据库写入失败时保留私有结果文件", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-totp-"));
  const resultPath = path.join(root, "totp-setup-result.json");
  const job = createJob({
    email: "totp@example.com",
    status: "completed",
    resultSaved: true,
    totpResultPath: resultPath,
    loginCheckpointAvailable: false,
  });
  const service = createService(job, {
    saveCredentials: async () => { throw new Error("fixture database unavailable"); },
    saveMetadata: async () => {},
  });

  await fs.writeFile(resultPath, JSON.stringify({
    version: 1,
    email: job.email,
    scope: job.scope,
    operation_id: job.operationId,
    secret: "NB2W45DFOIZAQWER",
    otpauth_uri: "otpauth://totp/OpenAI:totp@example.com?secret=NB2W45DFOIZAQWER",
    activation_succeeded: true,
    activation_mode: "automatic",
  }));
  await assert.rejects(service.finishTotp(job, 1, "SIGTERM"), /database unavailable/);
  assert.equal(job.status, "completed");
  assert.equal(job.totpSecret, "NB2W45DFOIZAQWER");
  await fs.access(resultPath);

  await fs.rm(root, { recursive: true, force: true });
});

test("TOTP 结果严格校验并支持已启用分支", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-totp-enabled-"));
  const resultPath = path.join(root, "totp-setup-result.json");
  const job = createJob({
    email: "already@example.com",
    status: "completed",
    resultSaved: true,
    totpResultPath: resultPath,
  });
  const service = createService(job, {
    saveCredentials: async () => true,
    saveMetadata: async () => {},
  });

  await fs.writeFile(resultPath, JSON.stringify({
    version: 1, email: job.email, scope: job.scope,
    operation_id: job.operationId, already_enabled: true,
  }));
  const result = await service.loadTotp(job);
  assert.equal(result.already_enabled, true);
  assert.equal(job.totpKnownEnabled, true);
  await service.finishTotp(job, 0, null);
  assert.equal(job.totpSetupError, "如需自动登录，请重新导入这个账号原有的 2FA 密钥");
  await assert.rejects(fs.access(resultPath));

  await fs.rm(root, { recursive: true, force: true });
});

test("密码操作结果先写入数据库快照，写入失败保留私有结果", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-password-commit-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resultPath = path.join(root, "password-add-result.json");
  const job = createJob({ passwordAddResultPath: resultPath, pendingNewPassword: "fixture-new-password" });
  let credentials = 0;
  const service = createService(job, {
    saveCredentials: async () => { credentials += 1; },
    saveMetadata: async () => { throw new Error("fixture metadata unavailable"); },
  });
  await fs.writeFile(resultPath, JSON.stringify({
    version: 1, email: job.email, scope: job.scope, operation_id: job.operationId,
    password: job.pendingNewPassword,
  }));
  await assert.rejects(service.finishPassword(job, 0, null), /metadata unavailable/);
  assert.equal(credentials, 1);
  assert.equal(job.accountSetupResult.password, "fixture-new-password");
  await fs.access(resultPath);
});

test("恢复失败会清理私有结果并保留续授权状态", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-restore-"));
  const resultPath = path.join(root, "totp-setup-result.json");
  await fs.writeFile(resultPath, "{}");
  const job = createJob({
    email: "restore@example.com",
    status: "totp_starting",
    resultSaved: false,
    loginCheckpointAvailable: true,
    totpResultPath: resultPath,
    totpSetupResumesAuthorization: true,
  });
  const service = createService(job, {
    saveCredentials: async () => true,
    saveMetadata: async () => {},
  });
  service.restoreTotp(job, "模拟失败");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(job.status, "resume_available");
  assert.equal(job.totpSetupError, "模拟失败");
  await assert.rejects(fs.access(resultPath));

  await fs.rm(root, { recursive: true, force: true });
});

test("TOTP 结果拒绝其他账号和已被替换的操作", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-identity-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resultPath = path.join(root, "totp-setup-result.json");
  const job = createJob({
    email: "identity@example.test", status: "totp_starting",
    totpResultPath: resultPath, operationId: "first", runId: "first-run",
  });
  const service = createService(job, {
    saveCredentials: async () => true, saveMetadata: async () => {},
  });
  const data = {
    version: 1, email: "other@example.test", secret: "JBSWY3DPEHPK3PXP",
    scope: job.scope, operation_id: job.operationId,
    otpauth_uri: "otpauth://totp/fixture?secret=JBSWY3DPEHPK3PXP",
  };
  await fs.writeFile(resultPath, JSON.stringify(data));
  await assert.rejects(service.loadTotp(job), /账号身份不一致/);
  assert.equal(job.totpSecret, "");
  for (const fields of [{ scope: "key:other" }, { operation_id: "old" }, { scope: undefined }]) {
    await fs.writeFile(resultPath, JSON.stringify({ ...data, email: job.email, ...fields }));
    await assert.rejects(service.loadTotp(job), /操作身份不一致/);
  }
  await fs.writeFile(resultPath, JSON.stringify({ ...data, email: job.email }));
  const pending = service.loadTotp(job);
  job.operationId = "second";
  job.runId = "second-run";
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(job.totpSetupSecret, undefined);
});

function createService(job, persistence) {
  return createAuxiliaryJobs({
    persistence,
    input: {
      normalizeTotpSecret(value) {
        const normalized = String(value || "").replace(/\s/g, "").toUpperCase();
        if (!/^[A-Z2-7]+$/.test(normalized)) throw new Error("invalid totp");
        return normalized;
      },
    },
    mail: { stop: () => {} },
    sms: { release: () => {} },
    enqueue(currentJob, mode, prompt) {
      currentJob.status = "queued";
      currentJob.queuedMode = mode;
      currentJob.prompt = prompt;
    },
    resetRun: async (currentJob, { preserveEnvironment = false } = {}) => {
      currentJob.runId = null;
      currentJob.runMode = null;
      currentJob.parserTail = "";
      currentJob.lastError = null;
      currentJob.child = null;
      if (!preserveEnvironment) {
        currentJob.environmentAttemptId = null;
        currentJob.environmentProfileId = null;
      }
    },
  });
}

function createJob(overrides) {
  return {
    id: "job-1",
    scope: "key:fixture",
    operationId: "fixture-operation",
    email: "account@example.com",
    status: "completed",
    resultSaved: true,
    logs: "",
    proxyUrl: null,
    password: "",
    hasPasswordCredential: false,
    totpSecret: "",
    hasTotpCredential: false,
    totpKnownEnabled: false,
    loginCheckpointAvailable: false,
    autoRepairBlocked: false,
    proxySessionAttemptIds: new Set(),
    environmentAttemptId: null,
    environmentProfileId: null,
    ...overrides,
  };
}
