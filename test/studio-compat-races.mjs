import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createStudioCompat } from "../src/studio-compat.mjs";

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
    startStudio: async (email) => withEmailJobLock(email, async () => {
      assert.equal(locked, true);
      const id = String(++sequence);
      const job = {
        id, operationId: `operation-${id}`, email,
        status: options.working ? "working" : "email_otp", outputPath,
      };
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
    maxWaitMs: 2000,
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
    post, result, jobs, get inputCalls() { return inputCalls; },
    async close() {
      await adapter.close();
      await new Promise((resolve) => server.close(resolve));
      assert.ok(path.resolve(outputRoot).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
      await fs.rm(outputRoot, { recursive: true, force: true });
    },
  };
}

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
