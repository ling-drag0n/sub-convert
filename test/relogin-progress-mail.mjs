import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createMailAutomation } from "../src/console/application/mail-automation.mjs";
import { createStudioCompat } from "../src/studio-compat.mjs";

function message(id, receivedAt, code) {
  return {
    id,
    received_at: new Date(receivedAt).toISOString(),
    body: `OpenAI security verification code: ${code}`,
  };
}

test("邮箱自动轮询会连续探测，第三次读取到新验证码后提交", { timeout: 5_000 }, async (t) => {
  const requestedAt = Date.now();
  const oldMessage = message("old", requestedAt - 60_000, "111111");
  const newMessage = message("new", requestedAt + 1_000, "654321");
  let requests = 0;
  let submitted;
  const mail = createMailAutomation({
    pollIntervalMs: 2,
    timeoutMs: 1_000,
    fetchForRequest: () => async () => {
      requests += 1;
      const messages = requests < 3 ? [oldMessage] : [oldMessage, newMessage];
      return new Response(JSON.stringify({ messages }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    submitCode: async (...args) => {
      submitted = args;
      args[0].mailStatus = "found";
    },
  });
  t.after(() => mail.close());
  const job = {
    status: "email_otp",
    child: {},
    mailApiUrl: "https://mail.fixture.test/inbox",
    mailOtpRequestedAt: requestedAt,
    mailPollRunning: false,
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    mailIntegration: { source: "personal", config: {} },
    logs: "",
  };

  await mail.baseline(job);
  await mail.poll(job);

  assert.ok(requests >= 3, `应至少读取 3 次，实际 ${requests} 次`);
  assert.equal(submitted?.[1]?.code, "654321");
  assert.equal(job.mailPollAttempts, requests - 1);
  assert.equal(job.mailPollRunning, false);
  assert.equal(job.mailStatus, "found");
});

test("Studio NDJSON progress 暴露邮箱轮询阶段、探测次数和人类可读状态", { timeout: 5_000 }, async (t) => {
  const job = {
    id: "mail-progress-job",
    operationId: "mail-progress-operation",
    email: "mail-progress@example.test",
    status: "email_otp",
    mailApiUrl: "https://mail.fixture.test/inbox",
    mailStatus: "polling",
    mailPollAttempts: 3,
    mailApiError: null,
    child: {},
    prompt: "正在自动获取邮箱验证码",
  };
  const adapter = createStudioCompat({
    readJson: async (req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      return JSON.parse(body);
    },
    sendJson: (res, status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    },
    withEmailJobLock: async (_email, operation) => operation(),
    access: { require() {} },
    startStudio: async () => job,
    publicJob: (value) => value,
    mail: { hasMailbox: () => true },
    pollIntervalMs: 2,
    maxWaitMs: 20,
    challengeTtlMs: 100,
  });
  const server = await new Promise((resolve) => {
    const instance = http.createServer((req, res) => {
      void adapter.handle(req, res, new URL(req.url, "http://localhost"));
    });
    instance.listen(0, "127.0.0.1", () => resolve(instance));
  });
  t.after(() => server.close());
  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/relogin`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-session-studio-client": "client-progress-000000001",
    },
    body: JSON.stringify({
      action: "start",
      email: job.email,
      auth_mode: "password",
      password: "fixture-password",
      inbox_url: job.mailApiUrl,
    }),
  });
  const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  const progress = lines.find((line) => line.type === "progress");
  assert.equal(progress?.stage, "email_otp_poll");
  assert.equal(progress?.mail_status, "polling");
  assert.equal(progress?.mail_poll_attempts, 3);
  assert.match(progress?.message || "", /自动获取邮箱验证码/);
  assert.equal(lines.at(-1)?.payload?.error?.code, "task_timeout");
});
