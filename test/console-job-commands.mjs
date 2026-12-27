import assert from "node:assert/strict";
import test from "node:test";

import { createJobCommands } from "../src/console/application/job-commands.mjs";

test("refresh 回退在取消或新操作后不回写，并且始终清理进行中标记", async () => {
  const fixture = createFixture();
  const job = createJob({
    status: "refreshing",
    runMode: "refresh",
    operationId: "operation-old",
  });

  const pending = fixture.commands.fallback(job);
  job.status = "starting";
  job.operationId = "operation-new";
  job.runId = "run-new";
  await pending;

  assert.equal(job.fallbackInProgress, false);
  assert.equal(fixture.calls.enqueues.length, 0);
  assert.equal(job.operationId, "operation-new");
});

test("resetRun 清理旧模式，取消排队中的 2FA 时使用 queuedMode", async () => {
  const fixture = createFixture();
  const job = createJob({
    status: "queued",
    runMode: "full",
    queuedMode: "totp_setup",
    totpSetupResumesAuthorization: true,
    child: null,
  });

  await fixture.commands.cancel(job);

  assert.equal(fixture.calls.finishTotp, 1);
  assert.equal(fixture.calls.finishPassword, 0);
  assert.equal(fixture.calls.smsRelease, 0);
  assert.equal(fixture.calls.savedMetadata, 1);

  const resetJob = createJob({ runMode: "refresh", queuedMode: "full" });
  await fixture.commands.resetRun(resetJob);
  assert.equal(resetJob.runMode, null);
  assert.equal(resetJob.queuedMode, null);
  assert.equal(resetJob.environmentAttemptId, null);
  assert.equal(resetJob.environmentProfileId, null);
  assert.equal(resetJob.environmentProxyTemplate, null);
});

test("resetRun 保留同一授权检查点的浏览器环境", async () => {
  const fixture = createFixture();
  const job = createJob({
    environmentAttemptId: "environment-attempt-1",
    environmentProfileId: "browser-profile-1",
    environmentProxyTemplate: "http://user:{sid}@proxy.fixture.test:8080",
  });

  await fixture.commands.resetRun(job, { preserveEnvironment: true });

  assert.equal(job.environmentAttemptId, "environment-attempt-1");
  assert.equal(job.environmentProfileId, "browser-profile-1");
  assert.equal(job.environmentProxyTemplate, "http://user:{sid}@proxy.fixture.test:8080");
});

test("恢复检查点时保留有效短信订单并恢复为 number_acquired", async () => {
  const fixture = createFixture();
  const submittedCode = "123456";
  const job = createJob({
    status: "resume_available",
    currentPhone: "+60123456789",
    smsClient: { id: "fixture-sms" },
    smsOrderId: "order-1",
    smsNumber: "+60123456789",
    smsStatus: "error",
    smsError: "旧进程已停止",
    smsLastSubmittedCode: submittedCode,
  });

  await fixture.commands.retry(job);

  assert.equal(job.smsStatus, "number_acquired");
  assert.equal(job.smsError, null);
  assert.equal(job.smsLastSubmittedCode, submittedCode);
  assert.equal(fixture.calls.enqueues.at(-1)[1], "full");
});

test("恢复检查点重试保留浏览器环境", async () => {
  const fixture = createFixture();
  const job = createJob({
    status: "resume_available",
    environmentAttemptId: "environment-attempt-1",
    environmentProfileId: "browser-profile-1",
    environmentProxyTemplate: "http://user:{sid}@proxy.fixture.test:8080",
  });

  await fixture.commands.retry(job);

  assert.equal(job.environmentAttemptId, "environment-attempt-1");
  assert.equal(job.environmentProfileId, "browser-profile-1");
  assert.equal(job.environmentProxyTemplate, "http://user:{sid}@proxy.fixture.test:8080");
});

test("非恢复授权重试创建新的浏览器环境", async () => {
  const fixture = createFixture();
  const job = createJob({
    status: "failed",
    environmentAttemptId: "environment-attempt-old",
    environmentProfileId: "browser-profile-old",
  });

  await fixture.commands.retry(job);

  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
});

test("恢复检查点显式切换代理时丢弃旧检查点并创建新授权", async () => {
  const fixture = createFixture();
  const job = createJob({
    status: "resume_available",
    proxyUrl: "http://old.proxy.fixture.test:8080",
    environmentAttemptId: "environment-attempt-old",
    environmentProfileId: "browser-profile-old",
    environmentProxyTemplate: "http://user:{sid}@old.proxy.fixture.test:8080",
  });

  await fixture.commands.retry(job, {
    proxyUrl: "http://new.proxy.fixture.test:8080",
  });

  assert.equal(job.proxyUrl, "http://new.proxy.fixture.test:8080/");
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  assert.equal(job.environmentProxyTemplate, null);
  assert.equal(job.loginCheckpointAvailable, false);
  assert.equal(fixture.calls.enqueues.at(-1)[1], "full");
});

test("仅邮箱更新保留完整水合的凭据，不隐式读取或回填旧值", async () => {
  const writes = [];
  const fixture = createFixture({
    async saveCredentials(_email, credentials) { writes.push(credentials); },
    async loadCredentials() { throw new Error("命令不应重复加载凭据"); },
  });
  const job = createJob({
    mailApiUrl: "http://mail.fixture.test/api/messages",
    mailRequestBody: '{"mailbox":"existing"}',
    totpSecret: "FIXTURE-TOTP",
  });

  await fixture.commands.updateCredentials(job, { preserveExistingCredentials: true });

  assert.deepEqual(writes, [{
    password: job.password,
    mailApiUrl: job.mailApiUrl,
    mailRequestBody: job.mailRequestBody,
    totpSecret: job.totpSecret,
    proxyUrl: null,
  }]);
  assert.equal(fixture.calls.savedMetadata, 0);
});

test("部分重登资料未携带收件箱时沿用任务已有取件地址", async () => {
  let saved;
  const fixture = createFixture({
    async saveCredentials(_email, credentials) { saved = credentials; },
  });
  const job = createJob({
    mailApiUrl: "http://mail.fixture.test/api/messages",
    mailRequestBody: '{"mailbox":"existing"}',
    totpSecret: "FIXTURE-TOTP",
  });

  await fixture.commands.updateCredentials(job, {
    password: "new-password",
    totpSecret: "FIXTURE-TOTP",
  });

  assert.equal(saved.mailApiUrl, job.mailApiUrl);
  assert.equal(saved.mailRequestBody, job.mailRequestBody);
  assert.equal(job.mailApiUrl, "http://mail.fixture.test/api/messages");
  assert.equal(job.mailStatus, "baseline");
});

test("SIWC 重登忽略外部邮件集成并保留任务级收件箱配置", async () => {
  let saved;
  const fixture = createFixture({
    async saveCredentials(_email, credentials) { saved = credentials; },
  });
  const taskMail = { source: "personal", config: { method: "GET", url: null, headers: {} } };
  const externalMail = { source: "default", config: { method: "POST", url: "https://other-mail.fixture.test/inbox", headers: {} } };
  const job = createJob({
    authorizationProfile: "siwc",
    mailApiUrl: "https://icloud-api.top/s/TOKEN/account%40example.com",
    mailRequestBody: "",
    mailIntegration: taskMail,
  });

  await fixture.commands.updateCredentials(job, {
    password: "new-password",
    totpSecret: "",
  }, { mailIntegration: externalMail, preserveMailIntegration: true });

  assert.equal(job.mailIntegration, taskMail);
  assert.equal(job.mailApiUrl, "https://icloud-api.top/s/TOKEN/account%40example.com");
  assert.equal(saved.mailApiUrl, job.mailApiUrl);
});

test("重新登录直接使用已水合凭据，不重复读取或重写凭据表", async () => {
  const fixture = createFixture({
    async saveCredentials() { throw new Error("重新登录不应重写未更改的凭据"); },
    async loadCredentials() { throw new Error("命令不应重复加载凭据"); },
  });
  const job = createJob({
    status: "completed",
    resultSaved: true,
    mailApiUrl: "http://mail.fixture.test/api/messages",
    mailRequestBody: '{"mailbox":"relogin"}',
  });

  await fixture.commands.relogin(job);

  assert.equal(fixture.calls.enqueues.length, 1);
  assert.equal(fixture.calls.enqueues[0][0], job);
  assert.equal(job.password, "old-password");
  assert.equal(job.mailApiUrl, "http://mail.fixture.test/api/messages");
  assert.equal(job.mailRequestBody, '{"mailbox":"relogin"}');
});

test("手动输入密码完整替换凭据时保留收码、2FA 和代理配置", async () => {
  let saved;
  const fixture = createFixture({
    async saveCredentials(email, credentials, scope) {
      saved = { email, credentials, scope };
    },
  });
  const job = createJob({
    scope: "key:fixture",
    status: "password",
    mailApiUrl: "http://mail.fixture.test/api/messages",
    mailRequestBody: '{"mailbox":"commands"}',
    totpSecret: "FIXTURE-TOTP",
    proxyUrl: "http://proxy.fixture.test:8080",
  });

  await fixture.commands.submitLocked(job, { action: "password", value: "new-password" });

  assert.equal(saved.email, job.email);
  assert.equal(saved.scope, job.scope);
  for (const field of ["mailApiUrl", "mailRequestBody", "totpSecret", "proxyUrl"]) {
    assert.equal(saved.credentials[field], job[field]);
  }
  assert.equal(saved.credentials.password, "new-password");
  assert.equal(job.password, "new-password");
  assert.equal(fixture.calls.savedMetadata, 1);
  assert.deepEqual(job.child.stdin.writes, ["new-password\n"]);
});

test("密码持久化返回后若 run 已切换，不向旧 child 写入密码", async () => {
  let resolveCredentials;
  const credentialsSaved = new Promise((resolve) => {
    resolveCredentials = resolve;
  });
  const fixture = createFixture({
    saveCredentials: () => credentialsSaved,
  });
  const job = createJob({ status: "password" });
  const oldChild = job.child;

  const pending = fixture.commands.submitLocked(job, { action: "password", value: "new-password" });
  await tick();
  job.runId = "run-new";
  job.operationId = "operation-new";
  job.child = createChild();
  resolveCredentials(true);
  await pending;

  assert.deepEqual(oldChild.stdin.writes, []);
  assert.deepEqual(job.child.stdin.writes, []);
  assert.equal(fixture.calls.savedMetadata, 0);
});

test("保存元数据返回后若 child 已更换，不向新旧 child 写入密码", async () => {
  let resolveMetadata;
  let metadataStarted;
  const metadataReady = new Promise((resolve) => {
    metadataStarted = resolve;
  });
  const metadataSaved = new Promise((resolve) => {
    resolveMetadata = resolve;
  });
  let fixture;
  fixture = createFixture({
    saveMetadata: async () => {
      fixture.calls.savedMetadata += 1;
      metadataStarted();
      await metadataSaved;
    },
  });
  const job = createJob({ status: "password" });
  const oldChild = job.child;

  const pending = fixture.commands.submitLocked(job, { action: "password", value: "new-password" });
  await metadataReady;
  const newChild = createChild();
  job.child = newChild;
  resolveMetadata();
  await pending;

  assert.deepEqual(oldChild.stdin.writes, []);
  assert.deepEqual(newChild.stdin.writes, []);
  assert.equal(fixture.calls.savedMetadata, 1);
});

test("重新登录等待旧执行器停止后才提交新操作", async () => {
  let releaseStop;
  let stopEntered;
  const entered = new Promise((resolve) => { stopEntered = resolve; });
  const stopped = new Promise((resolve) => { releaseStop = resolve; });
  const fixture = createFixture({
    async stopExecution() { stopEntered(); await stopped; },
  });
  const job = createJob({ status: "completed", resultSaved: true, proxyUrl: "http://fixture.test:8080" });
  const operation = fixture.commands.relogin(job);
  await entered;
  assert.equal(fixture.calls.enqueues.length, 0);
  releaseStop();
  await operation;
  assert.equal(fixture.calls.enqueues.length, 1);
  assert.equal(job.child, null);
});

test("恢复检查点时忽略页面新邮件配置，保留原任务快照", async () => {
  const fixture = createFixture();
  const original = { source: "default", config: { method: "GET", url: "https://original.test", headers: {} } };
  const job = createJob({
    status: "resume_available", mailIntegration: original,
    environmentAttemptId: "original-attempt", environmentProfileId: "chrome146",
  });
  await fixture.commands.retry(job, {
    mailIntegration: { source: "personal", config: { method: "GET", url: "https://new.test", headers: {} } },
  });
  assert.equal(job.mailIntegration, original);
  assert.equal(job.environmentAttemptId, "original-attempt");
});

test("新的完整授权使用显式邮件配置，未指定则继续保留任务快照", async () => {
  const fixture = createFixture();
  const original = { source: "default", config: { method: "GET", url: "https://original.test", headers: {} } };
  const next = { source: "personal", config: { method: "GET", url: "https://new.test", headers: {} } };
  const job = createJob({ status: "failed", mailIntegration: original });
  await fixture.commands.retry(job, { mailIntegration: next });
  assert.equal(job.mailIntegration, next);
  job.status = "failed";
  await fixture.commands.retry(job);
  assert.equal(job.mailIntegration, next);
});

test("已有取件地址的普通 OAuth 重试忽略页面默认邮件配置", async () => {
  const fixture = createFixture();
  const original = { source: "personal", config: { method: "GET", url: null, headers: {} } };
  const job = createJob({
    status: "failed",
    mailIntegration: original,
    mailApiUrl: "https://mail.fixture.test/s/TOKEN/account%40example.test",
  });

  await fixture.commands.retry(job, {
    mailIntegration: { source: "default", config: { method: "POST", url: "https://other.test", headers: {} } },
    preserveMailIntegration: true,
  });

  assert.equal(job.mailIntegration, original);
  assert.equal(job.mailApiUrl, "https://mail.fixture.test/s/TOKEN/account%40example.test");
});

test("只有固定邮件集成 URL 时，普通 OAuth 重试也保留任务邮件快照", async () => {
  const fixture = createFixture();
  const original = {
    source: "default",
    config: { method: "GET", url: "https://original.test", headers: {} },
  };
  const job = createJob({
    status: "failed",
    mailApiUrl: null,
    mailIntegration: original,
  });

  await fixture.commands.retry(job, {
    mailIntegration: { source: "personal", config: { method: "POST", url: "https://other.test", headers: {} } },
    preserveMailIntegration: true,
  });

  assert.equal(job.mailIntegration, original);
  assert.equal(job.mailApiUrl, null);
});

function createFixture({
  stopExecution = async (job) => { job.child?.kill("SIGTERM"); },
  ...overrides
} = {}) {
  const calls = {
    enqueues: [],
    finishTotp: 0,
    finishPassword: 0,
    smsRelease: 0,
    savedMetadata: 0,
  };
  const persistence = {
    async saveCredentials() {},
    async saveMetadata() {
      calls.savedMetadata += 1;
    },
    ...overrides,
  };
  const mail = {
    stop() {},
  };
  const sms = {
    stop() {},
    release() {
      calls.smsRelease += 1;
    },
  };
  const auxiliary = {
    async finishTotp() {
      calls.finishTotp += 1;
    },
    async finishPassword() {
      calls.finishPassword += 1;
    },
  };
  const commands = createJobCommands({
    persistence,
    input: {
      normalizeLoginCredentials(value) {
        return value;
      },
    },
    mail,
    sms,
    auxiliary,
    enqueue(job, mode, prompt) {
      calls.enqueues.push([job, mode, prompt]);
      job.status = "queued";
      job.queuedMode = mode;
    },
    withLock: async (_email, callback) => callback(),
    stopExecution,
    assertAuthorization: async () => {},
  });
  return { calls, commands };
}

function createJob(overrides = {}) {
  return {
    email: "account@example.com",
    status: "starting",
    prompt: "",
    runId: "run-old",
    operationId: "operation-old",
    runMode: "full",
    queuedMode: "full",
    queuedStartPrompt: null,
    queueRunId: "queue-old",
    runOutputPath: null,
    runOutputSaved: false,
    runOutputSeedHash: null,
    child: createChild(),
    currentPhone: null,
    phoneError: null,
    lastError: null,
    parserTail: "",
    securityCheckRequired: false,
    restartRequired: false,
    proxyRiskRetryCount: 0,
    proxyConnectionFailureCount: 0,
    environmentAttemptId: null,
    environmentProfileId: null,
    environmentProxyTemplate: null,
    proxyRiskRestarting: false,
    proxyAttemptParserTail: "",
    proxySessionAttemptIds: new Set(),
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    mailStatus: "baseline",
    mailApiUrl: null,
    mailRequestBody: "",
    mailPollToken: null,
    password: "old-password",
    hasPasswordCredential: true,
    totpSecret: "",
    proxyUrl: null,
    loginMode: "password",
    smsClient: null,
    smsOrderId: null,
    smsNumber: null,
    smsStatus: "idle",
    smsError: null,
    smsLastSubmittedCode: null,
    fallbackInProgress: false,
    totpKnownEnabled: false,
    resultSaved: false,
    loginCheckpointAvailable: true,
    totpSetupResumesAuthorization: false,
    passwordAddResumesAuthorization: false,
    authAutomationAttempt: {
      requirements: { password: false, emailOtp: false, mfa: false },
      automatic: { password: false, emailOtp: false, mfa: false },
      manual: { password: false, emailOtp: false, mfa: false },
    },
    logs: "",
    attempt: 1,
    completedAt: null,
    autoRepairOperation: null,
    sub2apiBindings: [],
    ...overrides,
  };
}

function createChild() {
  return {
    stdin: {
      writes: [],
      write(value) {
        this.writes.push(value);
      },
    },
    kill() {},
  };
}

async function tick() {
  await new Promise((resolve) => setImmediate(resolve));
}
