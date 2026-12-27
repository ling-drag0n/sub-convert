import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { fetchMailboxOtpCandidates } from "../src/mail-otp.mjs";
import { createMailAutomation } from "../src/console/application/mail-automation.mjs";

test("Key 和访客的旧后台邮件快照在基线与轮询前拒绝，不发送私人请求头", async (t) => {
  let requests = 0;
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("不应提交验证码"),
    fetchForRequest: () => async () => {
      requests += 1;
      return new Response("[]");
    },
  });
  t.after(() => mail.close());
  for (const scope of ["key:fixture", "guest:fixture"]) {
    const job = {
      scope, status: "email_otp", child: {},
      mailApiUrl: "https://admin-mail.example.test/inbox",
      mailIntegration: {
        source: "default",
        config: { method: "GET", url: "https://admin-mail.example.test/inbox", headers: { authorization: "PRIVATE" } },
      },
    };
    assert.throws(() => mail.baseline(job), { status: 403, code: "private_integration_forbidden" });
    assert.throws(() => mail.poll(job), { status: 403, code: "private_integration_forbidden" });
  }
  assert.equal(requests, 0);
});

test("邮件请求区分调用方取消和自身超时", { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  const pending = fetchMailboxOtpCandidates("http://mail.example.test/fixture", {
    signal: controller.signal,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(fetchMailboxOtpCandidates("http://mail.example.test/fixture", {
    timeoutMs: 10,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  }), /收码接口请求超时/);
});

test("基线后发现新邮件验证码会自动提交，不把旧验证码当成新验证码", { timeout: 5_000 }, async (t) => {
  const requestedAt = Date.now();
  const oldMessage = {
    id: "old-message",
    received_at: new Date(requestedAt - 60_000).toISOString(),
    body: "OpenAI verification code: 111111",
  };
  const newMessage = {
    id: "new-message",
    received_at: new Date(requestedAt + 1_000).toISOString(),
    body: "OpenAI security verification code: 654321",
  };
  let requests = 0;
  let submitted;
  const mail = createMailAutomation({
    pollIntervalMs: 1,
    timeoutMs: 1_000,
    submitCode: async (...args) => { submitted = args; },
    fetchForRequest: () => async () => {
      requests += 1;
      const messages = requests === 1 ? [oldMessage] : [oldMessage, newMessage];
      return new Response(JSON.stringify({ messages }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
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

  assert.ok(submitted, "应提交新邮件验证码");
  assert.equal(submitted[0], job);
  assert.equal(submitted[1].code, "654321");
  assert.notEqual(submitted[1].code, "111111");
  assert.equal(job.mailPollRunning, false);
});

test("关闭邮件服务会中断正在读取的基线请求", { timeout: 5_000 }, async (t) => {
  let requestArrived;
  const arrived = new Promise((resolve) => { requestArrived = resolve; });
  const server = http.createServer(() => requestArrived());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const mail = createMailAutomation({ submitCode: async () => assert.fail("基线读取不应提交验证码") });
  t.after(() => mail.close());
  const job = {
    mailApiUrl: `http://127.0.0.1:${server.address().port}/mail`,
    mailSeenCandidateKeys: new Set(), logs: "",
  };
  const baseline = mail.baseline(job);
  await arrived;
  await mail.close();
  await baseline;
  assert.equal(job.mailSeenCandidateKeys.size, 0);
  assert.equal(job.mailPollRunning, false);
});

test("每个任务使用自己的邮件配置快照，不读取其他任务或后台动态配置", { timeout: 5_000 }, async (t) => {
  const calls = [];
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("基线读取不应提交验证码"),
    fetchForRequest: (context) => (url, options) => {
      calls.push({ url, options: { ...options, headers: Object.fromEntries(options.headers) }, configured: context.configured });
      return new Response(JSON.stringify({ messages: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  t.after(() => mail.close());
  const jobA = {
    mailApiUrl: "https://mail-a.example.test/inbox",
    mailRequestBody: "a=1",
    mailIntegration: {
      source: "personal",
      config: {
        method: "POST",
        url: "https://mail-a.example.test/inbox",
        headers: { authorization: "Bearer PERSONAL_A" },
      },
    },
    mailSeenCandidateKeys: new Set(),
    logs: "",
  };
  const jobB = {
    scope: "admin:admin",
    mailApiUrl: "https://mail-b.example.test/inbox",
    mailRequestBody: "b=1",
    mailIntegration: {
      source: "default",
      config: {
        method: "POST",
        url: "https://mail-b.example.test/inbox",
        headers: { authorization: "Bearer DEFAULT_B" },
      },
    },
    mailSeenCandidateKeys: new Set(),
    logs: "",
  };

  await Promise.all([mail.baseline(jobA), mail.baseline(jobB)]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => ({
    url: call.url,
    configured: call.configured,
    method: call.options.method,
    body: call.options.body,
    authorization: call.options.headers.authorization,
  })), [
    {
      url: "https://mail-a.example.test/inbox",
      configured: true,
      method: "POST",
      body: "a=1",
      authorization: "Bearer PERSONAL_A",
    },
    {
      url: "https://mail-b.example.test/inbox",
      configured: true,
      method: "POST",
      body: "b=1",
      authorization: "Bearer DEFAULT_B",
    },
  ]);
});

test("邮件轮询在启动时冻结 URL、请求头和请求体", { timeout: 5_000 }, async (t) => {
  let resolveFetch;
  let captured;
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("验证码候选不应在本测试出现"),
    pollIntervalMs: 60_000,
    fetchForRequest: () => (url, options) => {
      captured = { url, options: { ...options, headers: Object.fromEntries(options.headers) } };
      return new Promise((resolve) => { resolveFetch = resolve; });
    },
  });
  t.after(() => mail.close());
  const job = {
    status: "email_otp",
    child: {},
    mailApiUrl: "https://mail.example.test/inbox",
    mailRequestBody: "before=1",
    mailOtpRequestedAt: null,
    mailIntegration: {
      source: "personal",
      config: {
        method: "POST",
        url: "https://mail.example.test/inbox",
        headers: { "x-token": "before" },
      },
    },
    mailPollRunning: false,
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    logs: "",
  };
  const poll = mail.poll(job);
  while (!resolveFetch) await new Promise((resolve) => setTimeout(resolve, 0));
  job.mailIntegration.config.headers["x-token"] = "after";
  job.mailRequestBody = "after=1";
  job.mailApiUrl = "https://other.example.test/inbox";
  resolveFetch(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
  job.child = null;
  await poll;
  assert.equal(captured.url, "https://mail.example.test/inbox");
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.body, "before=1");
  assert.equal(captured.options.headers["x-token"], "before");
});

test("配置 URL 不匹配账号 URL 时不携带配置请求头", { timeout: 5_000 }, async (t) => {
  let captured;
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("基线读取不应提交验证码"),
    fetchForRequest: (context) => (url, options) => {
      captured = { url, options: { ...options, headers: Object.fromEntries(options.headers) }, configured: context.configured };
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    },
  });
  t.after(() => mail.close());
  const job = {
    scope: "admin:admin",
    mailApiUrl: "https://personal-mail.example.test/inbox",
    mailRequestBody: "ignored=1",
    mailIntegration: {
      source: "default",
      config: {
        method: "GET",
        url: "https://admin-mail.example.test/inbox",
        headers: { authorization: "Bearer SHOULD_NOT_LEAK" },
      },
    },
    mailSeenCandidateKeys: new Set(),
    logs: "",
  };
  await mail.baseline(job);
  assert.equal(captured.url, "https://personal-mail.example.test/inbox");
  assert.equal(captured.configured, false);
  assert.equal(captured.options.method, "GET");
  assert.equal(captured.options.body, undefined);
  assert.equal(captured.options.headers.authorization, undefined);
});

test("个人 GET 配置在账号自带 URL 上附带个人请求头", { timeout: 5_000 }, async (t) => {
  let captured;
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("基线读取不应提交验证码"),
    fetchForRequest: (context) => (url, options) => {
      captured = { context, url, options: { ...options, headers: Object.fromEntries(options.headers) } };
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    },
  });
  t.after(() => mail.close());
  const job = {
    mailApiUrl: "https://personal-mail.example.test/inbox",
    mailIntegration: {
      source: "personal",
      config: {
        method: "GET",
        url: "",
        headers: { authorization: "Bearer PERSONAL_GET" },
      },
    },
    mailSeenCandidateKeys: new Set(),
    logs: "",
  };
  await mail.baseline(job);
  assert.equal(captured.context.source, "personal");
  assert.equal(captured.context.configured, false);
  assert.equal(captured.url, "https://personal-mail.example.test/inbox");
  assert.equal(captured.options.method, "GET");
  assert.equal(captured.options.headers.authorization, "Bearer PERSONAL_GET");
});

test("hasMailbox 识别固定邮件集成 URL", async (t) => {
  const mail = createMailAutomation({ submitCode: async () => {} });
  t.after(() => mail.close());
  assert.equal(mail.hasMailbox({
    mailApiUrl: "",
    mailIntegration: {
      source: "personal",
      config: { method: "GET", url: "https://mail.fixture.test/inbox", headers: {} },
    },
  }), true);
});

test("固定 GET 邮件集成使用配置 URL，不因账号未单独保存 URL 而失效", async (t) => {
  let captured;
  const mail = createMailAutomation({
    submitCode: async () => {},
    fetchForRequest: () => (url, options) => {
      captured = { url, options };
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    },
  });
  t.after(() => mail.close());
  const job = {
    mailApiUrl: "",
    mailIntegration: {
      source: "personal",
      config: { method: "GET", url: "https://mail.fixture.test/inbox", headers: {} },
    },
    mailSeenCandidateKeys: new Set(),
    logs: "",
  };
  await mail.baseline(job);
  assert.equal(mail.hasMailbox(job), true);
  assert.equal(captured.url, "https://mail.fixture.test/inbox");
  assert.equal(captured.options.method, "GET");
});

test("后台 GET 配置未指定固定 URL 时不向账号 URL 泄漏请求头", { timeout: 5_000 }, async (t) => {
  let captured;
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("基线读取不应提交验证码"),
    fetchForRequest: (context) => (url, options) => {
      captured = { context, url, options: { ...options, headers: Object.fromEntries(options.headers) } };
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    },
  });
  t.after(() => mail.close());
  const job = {
    scope: "admin:admin",
    mailApiUrl: "https://personal-mail.example.test/inbox",
    mailIntegration: {
      source: "default",
      config: {
        method: "GET",
        url: "",
        headers: { authorization: "Bearer DEFAULT_SECRET" },
      },
    },
    mailSeenCandidateKeys: new Set(),
    logs: "",
  };
  await mail.baseline(job);
  assert.equal(captured.context.source, "default");
  assert.equal(captured.context.configured, false);
  assert.equal(captured.url, "https://personal-mail.example.test/inbox");
  assert.equal(captured.options.method, "GET");
  assert.equal(captured.options.headers.authorization, undefined);
});

test("邮件 fetch 回调收到冻结的任务配置上下文", { timeout: 5_000 }, async (t) => {
  let receivedContext;
  let resolveFetch;
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("基线读取不应提交验证码"),
    fetchForRequest: (context) => {
      receivedContext = context;
      return () => new Promise((resolve) => { resolveFetch = resolve; });
    },
  });
  t.after(() => mail.close());
  const job = {
    scope: "admin:admin",
    mailApiUrl: "https://mail.example.test/inbox",
    mailRequestBody: "before=1",
    mailIntegration: {
      source: "default",
      config: {
        method: "POST",
        url: "https://mail.example.test/inbox",
        headers: { authorization: "SECRET_VALUE" },
      },
    },
    mailSeenCandidateKeys: new Set(),
    logs: "",
  };
  const baseline = mail.baseline(job);
  while (!resolveFetch) await new Promise((resolve) => setTimeout(resolve, 0));
  job.mailIntegration.source = "personal";
  job.mailIntegration.config.url = "https://changed.example.test/inbox";
  job.mailRequestBody = "after=1";
  resolveFetch(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
  await baseline;
  assert.equal(receivedContext.source, "default");
  assert.equal(receivedContext.url, "https://mail.example.test/inbox");
  assert.equal(receivedContext.body, "before=1");
  assert.equal(receivedContext.headers.authorization, "SECRET_VALUE");
});

test("基线错误会清洗个人请求头值", { timeout: 5_000 }, async (t) => {
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("基线读取不应提交验证码"),
    fetchForRequest: () => () => {
      throw new Error("upstream rejected Authorization SECRET_VALUE at https://mail.example.test/inbox");
    },
  });
  t.after(() => mail.close());
  const job = {
    mailApiUrl: "https://mail.example.test/inbox",
    mailIntegration: {
      source: "personal",
      config: {
        method: "GET",
        url: "https://mail.example.test/inbox",
        headers: { authorization: "SECRET_VALUE" },
      },
    },
    mailSeenCandidateKeys: new Set(),
    logs: "",
  };
  await mail.baseline(job);
  assert.equal(job.mailApiError.includes("SECRET_VALUE"), false);
  assert.equal(job.mailApiError.includes("https://mail.example.test"), false);
  assert.match(job.mailApiError, /<已隐藏请求头>/);
  assert.match(job.mailApiError, /<已隐藏接口地址>/);
  assert.equal(job.logs.includes("SECRET_VALUE"), false);
});

test("轮询错误会清洗个人请求头值", { timeout: 5_000 }, async (t) => {
  let calls = 0;
  const mail = createMailAutomation({
    submitCode: async () => assert.fail("错误请求不应提交验证码"),
    pollIntervalMs: 60_000,
    fetchForRequest: () => () => {
      calls += 1;
      throw new Error("header SECRET_VALUE rejected by https://mail.example.test/inbox");
    },
  });
  t.after(() => mail.close());
  const job = {
    status: "email_otp",
    child: {},
    mailApiUrl: "https://mail.example.test/inbox",
    mailOtpRequestedAt: null,
    mailPollRunning: false,
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    logs: "",
    mailIntegration: {
      source: "personal",
      config: {
        method: "GET",
        url: "https://mail.example.test/inbox",
        headers: { authorization: "SECRET_VALUE" },
      },
    },
  };
  const poll = mail.poll(job);
  while (!calls || !job.mailApiError) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(job.mailApiError.includes("SECRET_VALUE"), false);
  assert.equal(job.mailApiError.includes("https://mail.example.test"), false);
  assert.match(job.mailApiError, /<已隐藏请求头>/);
  job.child = null;
  mail.stop(job);
  await poll;
  assert.equal(job.logs.includes("SECRET_VALUE"), false);
});
