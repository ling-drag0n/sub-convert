import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createStudioCompat } from "../src/studio-compat.mjs";
import { parseReloginInput } from "../web/src/studio/domain/relogin-input.mjs";
import { resumeEmailCode, startRelogin } from "../web/src/studio/api/relogin.mjs";
import { describeReloginFailure } from "../web/src/studio/domain/relogin-errors.mjs";

async function fixture(options = {}) {
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "studio-races-"));
  const outputPath = path.join(outputRoot, "fixture.json");
  await fs.writeFile(outputPath, JSON.stringify({
    accounts: [{ credentials: { email: options.outputEmail || "race@example.test", access_token: "AT", refresh_token: "RT", id_token: "ID" } }],
  }));
  const jobs = new Map();
  const locks = new Map();
  let sequence = 0;
  let locked = false;
  let inputCalls = 0;
  let receivedCredentials;
  let receivedStartOptions;
  async function withEmailJobLock(email, operation) {
    const previous = locks.get(email) || Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      assert.equal(locked, false);
      locked = true;
      try { return await operation(); } finally { locked = false; }
    });
    locks.set(email, current);
    try { return await current; } finally { if (locks.get(email) === current) locks.delete(email); }
  }
  const sendJson = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const adapter = createStudioCompat({
    readJson: async (req) => { let body = ""; for await (const chunk of req) body += chunk; return JSON.parse(body); },
    sendJson, withEmailJobLock,
    access: { require() {} },
    startStudio: async (email, credentials, _principal, startOptions = {}) => withEmailJobLock(email, async () => {
      assert.equal(locked, true);
      receivedCredentials = structuredClone(credentials);
      receivedStartOptions = structuredClone(startOptions);
      const id = String(++sequence);
      const job = {
        id, operationId: `operation-${id}`, email,
        status: options.status || (options.working ? "working" : "email_otp"), outputPath,
        mailApiUrl: credentials.mailApiUrl || "",
        mailStatus: options.mailStatus || (credentials.mailApiUrl ? "error" : "manual"),
        phoneError: options.phoneError || null,
        authorizationMode: startOptions.authorizationMode || options.authorizationMode || "oauth",
      };
      if (options.verificationFailure) {
        Object.assign(job, { status: "failed", verificationFailure: options.verificationFailure, lastError: "登录已停止" });
      }
      jobs.set(job.id, job);
      return job;
    }),
    submitJobInput: async (job, body) => {
      assert.equal(locked, true, "续传必须持有邮箱锁");
      if (!/^\d{6}$/.test(body.value)) throw Object.assign(new Error("invalid code"), { status: 400 });
      inputCalls += 1;
      await delay(60);
      if (options.completeOnInput) {
        job.status = "completed";
        job.resultSaved = true;
        return;
      }
      job.status = "working";
      const timer = setTimeout(() => { if (job.status === "working") { job.status = "completed"; job.resultSaved = true; } }, 60);
      timer.unref();
    },
    cancelJob: async (job, _principal, expectedOperationId) => withEmailJobLock(job.email, async () => {
      assert.equal(locked, true, "取消必须持有邮箱锁");
      if (job.operationId !== expectedOperationId) return "superseded";
      if (["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status)) return job.status;
      job.status = "canceled";
      return job.status;
    }),
    publicJob: (job) => job,
    network: {
      capabilities: () => ({}),
      refresh: async (body) => { throw new Error(`upstream echoed ${body.refresh_token}`); },
    },
    pollIntervalMs: 5,
    maxWaitMs: options.maxWaitMs || 2000,
    challengeTtlMs: options.ttl || 1000,
    sweepIntervalMs: 10,
  });
  const server = http.createServer((req, res) => { void adapter.handle(req, res, new URL(req.url, "http://localhost")); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (body, pathname = "/api/v1/relogin") => {
    const response = await fetch(`${base}${pathname}`, {
      method: "POST", headers: { "content-type": "application/json", "x-session-studio-client": "client-race-0000000000001" },
      body: JSON.stringify(body),
    });
    return response;
  };
  const result = async (response) => {
    const body = await response.text();
    return response.headers.get("content-type").includes("ndjson") ? JSON.parse(body.trim().split("\n").at(-1)).payload : JSON.parse(body);
  };
  return {
    post, result, jobs, base, get inputCalls() { return inputCalls; },
    get receivedCredentials() { return receivedCredentials; },
    get receivedStartOptions() { return receivedStartOptions; },
    async close() {
      await adapter.close();
      await new Promise((resolve) => server.close(resolve));
      assert.ok(path.resolve(outputRoot).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
      await fs.rm(outputRoot, { recursive: true, force: true });
    },
  };
}

test("Studio 未显式传授权目标时沿用已有 Web 任务模式", async () => {
  const f = await fixture({ authorizationMode: "web" });
  try {
    const started = await f.result(await f.post({
      action: "start", email: "web-mode@example.test", auth_mode: "email_otp",
    }));
    assert.equal(f.receivedStartOptions.authorizationMode, undefined);
    assert.equal(started.challenge.reason, "web_session_required");
    assert.equal(started.authorization_mode, "web");
  } finally {
    await f.close();
  }
});

test("手机号 challenge 携带后端识别出的真实发送错误", async () => {
  const message = "该手机号触发了风控，请更换手机号或稍后重试";
  const f = await fixture({ status: "phone", phoneError: message });
  try {
    const started = await f.result(await f.post({
      action: "start", email: "phone-error@example.test", auth_mode: "password", password: "FIXTURE_PASSWORD",
    }));
    assert.equal(started.challenge.type, "phone_number");
    assert.equal(started.challenge.reason, "invalid_number");
    assert.equal(started.challenge.message, message);
  } finally {
    await f.close();
  }
});

test("续传拒绝更改授权模式，原验证仍能按既定模式完成", async () => {
  const f = await fixture({ completeOnInput: true });
  try {
    const started = await f.result(await f.post({
      action: "start", email: "race@example.test", auth_mode: "email_otp",
    }));
    const invalid = await f.post({
      action: "resume", challenge_id: started.challenge.id,
      email_code: "123456", authorization_mode: "web",
    });
    assert.equal(invalid.status, 409);
    assert.equal((await f.result(invalid)).error.code, "authorization_mode_mismatch");
    assert.equal(f.inputCalls, 0);
    const valid = await f.result(await f.post({
      action: "resume", challenge_id: started.challenge.id,
      email_code: "123456", authorization_mode: "oauth",
    }));
    assert.equal(valid.status, "completed");
    assert.equal(valid.authorization_mode, "oauth");
  } finally { await f.close(); }
});

test("重登接口和前端区分安全验证与校验未完成，均不自动重试", async (t) => {
  for (const [code, label] of [
    ["security_challenge_required", "需要安全验证"],
    ["security_verification_incomplete", "登录安全校验未完成"],
  ]) {
    const f = await fixture({ verificationFailure: code });
    t.after(() => f.close());
    const payload = await f.result(await f.post({
      action: "start", email: "review@example.test", auth_mode: "email_otp",
    }));
    assert.equal(payload.error.code, code);
    assert.equal(payload.error.retryable, false);
    const description = describeReloginFailure(payload);
    assert.equal(description.label, label);
    assert.match(description.suggestion, /官方登录页/);
  }
});

test("HTTP 504 或网络错误消息包含超时时，前端显示登录超时而不是网络错误", () => {
  for (const payload of [
    { status: 504, error: { code: "network_error", message: "network error" } },
    { error: { code: "network_error", message: "upstream timed out" } },
  ]) {
    const description = describeReloginFailure(payload);
    assert.equal(description.code, "task_timeout");
    assert.equal(description.label, "登录超时");
    assert.equal(description.stage, "timeout");
  }
  const aliasWithTimeoutText = describeReloginFailure({
    error: { code: "network_error", message: "等待超时" },
  });
  assert.equal(aliasWithTimeoutText.code, "task_timeout");
  assert.equal(aliasWithTimeoutText.stage, "timeout");
});

test("混合账密与收件箱从前端进入同一任务，超时后备用邮箱挑战可原地完成", { timeout: 5000 }, async () => {
  const f = await fixture({ completeOnInput: true, mailStatus: "timeout" });
  try {
    const { candidates, issues } = parseReloginInput(JSON.stringify({
      email: "race@example.test",
      password: "FIXTURE_PASSWORD",
      totp_secret: "JBSWY3DPEHPK3PXP",
      inbox_url: "https://mail.fixture.test/inbox",
    }));
    assert.deepEqual(issues, []);
    assert.equal(candidates[0].authMode, "password_2fa");
    const options = { fetchImpl: (_url, init) => fetch(`${f.base}/api/v1/relogin`, init) };
    const started = await startRelogin(candidates[0], options);
    assert.equal(f.receivedCredentials.password, "FIXTURE_PASSWORD");
    assert.equal(f.receivedCredentials.totpSecret, "JBSWY3DPEHPK3PXP");
    assert.equal(f.receivedCredentials.mailApiUrl, "https://mail.fixture.test/inbox");
    assert.equal(started.challenge.type, "email_otp");
    const resumed = await resumeEmailCode(started.challenge.id, "123456", options);
    assert.equal(resumed.status, "completed");
    assert.equal(f.jobs.size, 1, "备用验证续传不能创建第二个授权任务");
    assert.equal([...f.jobs.values()][0].status, "completed");
    assert.equal(f.inputCalls, 1);
  } finally { await f.close(); }
});

test("已有取件地址时，收码接口瞬时错误不会降级成手动邮箱弹窗", { timeout: 5000 }, async () => {
  const f = await fixture({ maxWaitMs: 40, mailStatus: "error" });
  try {
    const response = await f.post({
      action: "start",
      email: "mail-retry@example.test",
      auth_mode: "password",
      password: "FIXTURE_PASSWORD",
      inbox_url: "https://mail.fixture.test/inbox",
    });
    const payload = await f.result(response);
    assert.equal(payload.error.code, "task_timeout");
    assert.notEqual(payload.status, "challenge_required");
  } finally { await f.close(); }
});

test("邮箱自动取码阶段通过 NDJSON 实时报告阶段和收码状态", { timeout: 5000 }, async () => {
  const f = await fixture({ maxWaitMs: 40, mailStatus: "error" });
  try {
    const response = await f.post({
      action: "start",
      email: "mail-progress@example.test",
      auth_mode: "password",
      password: "FIXTURE_PASSWORD",
      inbox_url: "https://mail.fixture.test/inbox",
    });
    const lines = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
    const progress = lines.find(line => line.type === "progress");
    assert.equal(progress.status, "running");
    assert.equal(progress.stage, "email_otp_poll");
    assert.equal(progress.mail_status, "error");
    assert.match(progress.message, /收件箱暂时读取失败/);
    assert.equal(lines.at(-1).type, "result");
    assert.equal(lines.at(-1).payload.error.code, "task_timeout");
  } finally { await f.close(); }
});

test("并发重复 resume 只接受一次且不会取消已取得锁的请求", { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    const started = await f.result(await f.post({ action: "start", email: "race@example.test", auth_mode: "email_otp" }));
    const resumeBody = { action: "resume", challenge_id: started.challenge.id, email_code: "123456" };
    const pending = f.post(resumeBody);
    await delay(10);
    const repeated = await f.post(resumeBody);
    assert.equal(repeated.status, 409);
    assert.equal((await f.result(repeated)).error.code, "challenge_busy");
    assert.equal((await f.result(await pending)).status, "completed");
    assert.equal(f.inputCalls, 1);
    assert.equal([...f.jobs.values()][0].status, "completed");
  } finally { await f.close(); }
});

test("无效验证码保留 challenge，随后可提交有效验证码", { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    const started = await f.result(await f.post({ action: "start", email: "race@example.test", auth_mode: "email_otp" }));
    const invalid = await f.post({ action: "resume", challenge_id: started.challenge.id, email_code: "bad" });
    assert.equal(invalid.status, 400);
    await f.result(invalid);
    const valid = await f.result(await f.post({ action: "resume", challenge_id: started.challenge.id, email_code: "123456" }));
    assert.equal(valid.status, "completed");
  } finally { await f.close(); }
});

test("读取流的浏览器断线会取消仍运行的任务", { timeout: 5000 }, async () => {
  const f = await fixture({ working: true });
  try {
    const response = await f.post({ action: "start", email: "race@example.test", auth_mode: "password", password: "FIXTURE" });
    await response.body.cancel();
    for (let i = 0; i < 100 && [...f.jobs.values()][0]?.status !== "canceled"; i += 1) await delay(10);
    assert.equal([...f.jobs.values()][0].status, "canceled");
  } finally { await f.close(); }
});

test("过期 challenge 经邮箱锁取消，旧 ID 不能续传", { timeout: 5000 }, async () => {
  const f = await fixture({ ttl: 40 });
  try {
    const started = await f.result(await f.post({ action: "start", email: "race@example.test", auth_mode: "email_otp" }));
    for (let i = 0; i < 100 && [...f.jobs.values()][0].status !== "canceled"; i += 1) await delay(10);
    assert.equal([...f.jobs.values()][0].status, "canceled");
    const expired = await f.post({ action: "resume", challenge_id: started.challenge.id, email_code: "123456" });
    assert.equal(expired.status, 410);
    await f.result(expired);
  } finally { await f.close(); }
});

test("请求中的已知明文 token 不会被上游错误反射回页面", async () => {
  const f = await fixture();
  try {
    const response = await f.post({ provider: "openai", refresh_token: "fixture-refresh-private" }, "/api/v1/token/refresh");
    const body = await response.text();
    assert.equal(response.status, 502);
    assert.equal(body.includes("fixture-refresh-private"), false);
    assert.ok(body.includes("[已隐藏]"));
  } finally { await f.close(); }
});

test("非对象 JSON 请求返回 400，不误报上游 502", async () => {
  const f = await fixture();
  try {
    for (const body of [null, [], "invalid", 42]) {
      const response = await f.post(body);
      assert.equal(response.status, 400);
      assert.equal((await f.result(response)).error.code, "invalid_body");
    }
  } finally { await f.close(); }
});

test("未知验证类型拒绝执行，原 challenge 仍可正确续传", async () => {
  const f = await fixture();
  try {
    const started = await f.result(await f.post({ action: "start", email: "race@example.test", auth_mode: "email_otp" }));
    const invalid = await f.post({ action: "resume", challenge_id: started.challenge.id, challenge_type: "garbage", email_code: "123456" });
    assert.equal(invalid.status, 400);
    assert.equal((await f.result(invalid)).error.code, "invalid_challenge_type");
    assert.equal(f.inputCalls, 0);
    const result = await f.result(await f.post({ action: "resume", challenge_id: started.challenge.id, email_code: "123456" }));
    assert.equal(result.status, "completed");
  } finally { await f.close(); }
});

test("旧 challenge 的到期与取消不会终止同一邮箱上的新操作", async () => {
  const f = await fixture({ ttl: 40 });
  try {
    const started = await f.result(await f.post({ action: "start", email: "race@example.test", auth_mode: "email_otp" }));
    const job = [...f.jobs.values()][0];
    job.operationId = "replacement-operation";
    job.status = "working";
    const cancelled = await f.post({ action: "cancel", challenge_id: started.challenge.id });
    assert.equal(cancelled.status, 410);
    await f.result(cancelled);
    await delay(100);
    assert.equal(job.status, "working");
    assert.equal(f.inputCalls, 0);
  } finally { await f.close(); }
});

test("验证码提交完成后到达的取消不会返回假取消成功", async () => {
  const f = await fixture({ completeOnInput: true });
  try {
    const started = await f.result(await f.post({ action: "start", email: "race@example.test", auth_mode: "email_otp" }));
    const resumed = f.post({ action: "resume", challenge_id: started.challenge.id, email_code: "123456" });
    await delay(10);
    const cancelled = await f.post({ action: "cancel", challenge_id: started.challenge.id });
    assert.equal(cancelled.status, 409);
    assert.equal((await f.result(cancelled)).error.code, "already_completed");
    assert.equal((await f.result(await resumed)).status, "completed");
    assert.equal([...f.jobs.values()][0].status, "completed");
  } finally { await f.close(); }
});

test("结果邮箱不匹配或指定账号 ID 缺失时不返回其他凭据", async () => {
  for (const options of [{ outputEmail: "other@example.test" }, { accountId: "missing-account" }]) {
    const f = await fixture(options);
    try {
      const started = await f.result(await f.post({
        action: "start", email: "race@example.test", auth_mode: "email_otp", account_id: options.accountId,
      }));
      const result = await f.result(await f.post({ action: "resume", challenge_id: started.challenge.id, email_code: "123456" }));
      assert.equal(result.status, "failed");
      assert.equal(result.error.code, "account_mismatch");
      assert.equal(result.credential, undefined);
    } finally { await f.close(); }
  }
});
