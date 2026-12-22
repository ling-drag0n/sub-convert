import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { createStudioNetwork as createStudioNetworkFactory } from "../src/studio-network.mjs";

const fixtureLockRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-network-locks-"));
let fixtureNetworkId = 0;
after(() => fs.rm(fixtureLockRoot, { recursive: true, force: true }));

const fixtureAccess = { require() {} };
const fixtureAdmission = {
  run({ operation, signal }) {
    return operation(signal);
  },
};

function createStudioNetwork(options = {}) {
  return createStudioNetworkFactory({
    access: fixtureAccess,
    admission: fixtureAdmission,
    ...options,
    env: {
      ...options.env,
      SUB_CONVERT_OAUTH_LOCK_ROOT: path.join(fixtureLockRoot, String(fixtureNetworkId++)),
    },
  });
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sseResponse(events, status = 200) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

function ndjsonResponse(events, status = 200) {
  return new Response(events.map((event) => JSON.stringify(event)).join("\n"), {
    status,
    headers: { "content-type": "application/x-ndjson" },
  });
}

test("refresh 使用 OpenAI 官方 endpoint、默认 client_id 和 form body", async () => {
  let request;
  const network = createStudioNetwork({
    env: {},
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse({ access_token: "access-new", refresh_token: "refresh-new" });
    },
  });
  const result = await network.refresh({
    provider: "openai",
    refresh_token: "refresh-old",
  });
  assert.equal(result.access_token, "access-new");
  assert.equal(request.url, "https://auth.openai.com/oauth/token");
  assert.equal(request.options.headers["Content-Type"], "application/x-www-form-urlencoded");
  const body = new URLSearchParams(request.options.body);
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("client_id"), "app_EMoamEEZ73f0CkXaXp7hrann");
});

test("refresh 拒绝未知 provider、缺失 token 和未配置 Anthropic client", async () => {
  const network = createStudioNetwork({
    env: { STUDIO_ANTHROPIC_TOKEN_URL: "https://anthropic.test/token" },
    fetchImpl: async () => jsonResponse({ access_token: "unused" }),
  });
  await assert.rejects(
    network.refresh({ provider: "other", refresh_token: "x" }),
    (error) => error.code === "invalid_provider" && error.status === 400,
  );
  await assert.rejects(
    network.refresh({ provider: "openai", refresh_token: "__missing_refresh_token__" }),
    (error) => error.code === "not_refreshable",
  );
  await assert.rejects(
    network.refresh({ provider: "anthropic", refresh_token: "x" }),
    (error) => error.code === "client_id_required" && error.status === 400,
  );
});

test("refresh 保留上游认证错误字段", async () => {
  const network = createStudioNetwork({
    env: { STUDIO_OPENAI_TOKEN_URL: "https://mock.test/token" },
    fetchImpl: async () => jsonResponse({
      error: { code: "invalid_grant", message: "expired", provider_status: 401 },
    }, 401),
  });
  await assert.rejects(
    network.refresh({ provider: "openai", refresh_token: "expired" }),
    (error) =>
      error.status === 401 &&
      error.code === "invalid_grant" &&
      error.requires_relogin === true &&
      error.provider_status === 401,
  );
});

test("lookup 按 RFC6238 SHA1 向量生成 8 位 TOTP", async () => {
  const timestamp = 59_000;
  const network = createStudioNetwork({
    now: () => timestamp,
    loadMfaSecret: async (email) =>
      email === "local@example.com"
        ? {
            secret: "otpauth://totp/RFC?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm=SHA1&digits=8&period=30",
          }
        : null,
    fetchImpl: async () => {
      throw new Error("不应调用上游");
    },
  });
  const result = await network.lookup({ email: "LOCAL@example.com" });
  assert.equal(result.source, "local");
  assert.equal(result.code, "94287082");
  assert.equal(result.found, true);
});

test("lookup 无本地 secret 且无上游时返回 found:false，不伪造验证码", async () => {
  const network = createStudioNetwork({
    loadMfaSecret: async () => null,
    fetchImpl: async () => {
      throw new Error("不应调用上游");
    },
  });
  const result = await network.lookup({ email: "missing@example.com" });
  assert.equal(result.found, false);
  assert.equal(result.code, "");
  assert.equal(result.source, "none");
});

test("lookup 多邮箱按显式 email 映射乱序结果，缺项不串号", async () => {
  let request;
  const network = createStudioNetwork({
    env: { STUDIO_MFA_UPSTREAM_URL: "https://mfa.test/api/v1/mfa" },
    loadMfaSecret: async (email) =>
      email === "local@example.com" ? "JBSWY3DPEHPK3PXP" : null,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse({
        results: [
          { email: "missing@example.com", code: "" },
          { email: "remote-two@example.com", code: "222222" },
          { email: "remote-one@example.com", code: "111111" },
        ],
      });
    },
  });
  const result = await network.lookup({
    emails: ["local@example.com", "remote-one@example.com", "remote-two@example.com", "missing@example.com"],
  });
  assert.equal(request.url, "https://mfa.test/api/v1/mfa/codes");
  assert.deepEqual(JSON.parse(request.options.body), {
    emails: ["remote-one@example.com", "remote-two@example.com", "missing@example.com"],
  });
  assert.equal(result.results[0].source, "local");
  assert.equal(result.results[1].code, "111111");
  assert.equal(result.results[2].code, "222222");
  assert.equal(result.results[3].found, false);
  assert.equal(result.results[3].code, "");
});

test("probe 解析 SSE 成功响应", async () => {
  let request;
  const network = createStudioNetwork({
    env: { STUDIO_PROBE_URL: "https://probe.test/v1/probe" },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return sseResponse([{ status: "active", answer: "ok", model: "gpt-6-astra" }]);
    },
  });
  const result = await network.probe(
    { access_token: "access", account_id: "acct", model: "gpt-6-astra" },
    { clientId: "client-1" },
  );
  assert.equal(result.status, "active");
  assert.equal(request.options.headers["X-Session-Studio-Probe"], "1");
  assert.equal(request.options.headers["X-Session-Studio-Client"], "client-1");
});

test("probe 默认直连 Codex Responses，解析 response.completed SSE", async () => {
  let request;
  const network = createStudioNetwork({
    fetchImpl: async (url, options) => {
      request = { url, options };
      return sseResponse([
        { type: "response.output_text.delta", delta: "O" },
        { type: "response.output_text.delta", delta: "K" },
        {
          type: "response.completed",
          response: { model: "gpt-5.6-sol", output_text: "OK" },
        },
      ]);
    },
  });
  const result = await network.probe(
    { access_token: "access", account_id: "acct", model: "gpt-5.6-sol" },
    { clientId: "client-1" },
  );
  assert.equal(request.url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(request.options.headers.Authorization, "Bearer access");
  assert.equal(request.options.headers["chatgpt-account-id"], "acct");
  const body = JSON.parse(request.options.body);
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.equal(body.reasoning.effort, "xhigh");
  assert.equal("tools" in body, false);
  assert.deepEqual({ ...result, latency_ms: 0 }, {
    status: "active",
    answer: "OK",
    model: "gpt-5.6-sol",
    reasoning_effort: "xhigh",
    latency_ms: 0,
  });
});

test("probe 认证失败返回 requires_relogin 和 recovery_id，并绑定 recovery client", async () => {
  const network = createStudioNetwork({
    env: {
      STUDIO_PROBE_URL: "https://probe.test/v1/probe",
      STUDIO_PROBE_RECOVERY_URL: "https://probe.test/v1/recovery",
      STUDIO_RECOVERY_TTL_MS: "1000",
    },
    fetchImpl: async (url) => {
      if (url.endsWith("/recovery")) return jsonResponse({ released: true });
      return jsonResponse({
        error: {
          code: "auth_failed",
          message: "expired",
          requires_relogin: true,
          provider_status: 401,
        },
      }, 401);
    },
  });
  await assert.rejects(
    network.probe({ access_token: "expired" }, { clientId: "client-1" }),
    (error) =>
      error.requires_relogin === true &&
      /^[A-Za-z0-9_-]{43}$/.test(error.recovery_id) &&
      error.provider_status === 401,
  );
  await assert.rejects(
    network.releaseRecovery({ recovery_id: "bad-recovery-id" }, { clientId: "other" }),
    (error) => error.code === "recovery_not_owned" && error.status === 403,
  );
  let recoveryId;
  try {
    await network.probe({ access_token: "expired" }, { clientId: "client-1" });
  } catch (error) {
    recoveryId = error.recovery_id;
  }
  assert.match(recoveryId, /^[A-Za-z0-9_-]{43}$/);
  const result = await network.releaseRecovery(
    { recovery_id: recoveryId },
    { clientId: "client-1" },
  );
  assert.deepEqual(result, { released: true, recovery_id: recoveryId });
});

test("probe 支持 AbortSignal，并返回带 code/status 的取消错误", async () => {
  const controller = new AbortController();
  const network = createStudioNetwork({
    env: { STUDIO_PROBE_URL: "https://probe.test/v1/probe" },
    fetchImpl: async (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
  controller.abort();
  await assert.rejects(
    network.probe({ access_token: "access" }, { signal: controller.signal }),
    (error) => error.code === "aborted" && error.status === 0 && error.name === "AbortError",
  );
});

test("响应体读取期间超时会中止慢 body", async () => {
  const network = createStudioNetwork({
    env: { STUDIO_OPENAI_TOKEN_URL: "https://mock.test/token", STUDIO_REFRESH_TIMEOUT_MS: "20" },
    fetchImpl: async () => {
      let timer;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          timer = setTimeout(() => {
            try {
              controller.enqueue(new TextEncoder().encode('"access_token":"late"}'));
              controller.close();
            } catch {}
          }, 100);
        },
        cancel() {
          clearTimeout(timer);
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    },
  });
  await assert.rejects(
    network.refresh({ provider: "openai", refresh_token: "refresh" }),
    (error) => error.code === "timeout",
  );
});

test("响应体读取期间支持外部 AbortSignal", async () => {
  const controller = new AbortController();
  const network = createStudioNetwork({
    env: { STUDIO_OPENAI_TOKEN_URL: "https://mock.test/token", STUDIO_REFRESH_TIMEOUT_MS: "1000" },
    fetchImpl: async () => {
      const body = new ReadableStream({
        start(streamController) {
          streamController.enqueue(new TextEncoder().encode("{"));
          setTimeout(() => controller.abort(), 20);
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    },
  });
  await assert.rejects(
    network.refresh({ provider: "openai", refresh_token: "refresh" }, { signal: controller.signal }),
    (error) => error.code === "aborted" && error.name === "AbortError",
  );
});

test("probe 非认证错误不伪造 active 或 requires_relogin", async () => {
  const network = createStudioNetwork({
    env: { STUDIO_PROBE_URL: "https://probe.test/v1/probe" },
    fetchImpl: async () => jsonResponse({
      error: { code: "model_not_found", message: "unsupported model" },
    }, 403),
  });
  await assert.rejects(
    network.probe({ access_token: "access", model: "bad-model" }),
    (error) =>
      error.code === "model_not_found" &&
      error.requires_relogin === false &&
      error.recovery_id === undefined,
  );
});

test("capabilities 只报告服务端配置能力", () => {
  const network = createStudioNetwork({
    env: {},
  });
  const result = network.capabilities();
  assert.equal(result.mfa.local, true);
  assert.equal(result.probe.configured, true);
  assert.equal(result.refresh.anthropicConfigured, false);
});

test("收到完整 JSON 但尚未 EOF 时取消不会被当成成功", async () => {
  const controller = new AbortController();
  const network = createStudioNetwork({
    env: {},
    fetchImpl: async () => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"access_token":"fixture"}'));
        setTimeout(() => controller.abort(), 10);
      },
    }), { headers: { "content-type": "application/json" } }),
  });
  await assert.rejects(network.refresh({ provider: "openai", refresh_token: "fixture" }, { signal: controller.signal }),
    (error) => error.name === "AbortError");
});

test("默认测活发送固定糖果题，不传 tools，完整文本不重复拼接", async () => {
  let request;
  const network = createStudioNetwork({
    env: {},
    fetchImpl: async (_url, options) => {
      request = JSON.parse(options.body);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers["chatgpt-account-id"], undefined);
      return sseResponse([
        { type: "response.output_text.delta", delta: "10" },
        { type: "response.output_text.done", text: "10" },
        { type: "response.completed", response: { output: [{ content: [{ type: "output_text", text: "10" }] }] } },
      ]);
    },
  });
  const result = await network.probe({ access_token: "fixture" });
  assert.match(request.input[0].content[0].text, /12.*5.*3/);
  assert.match(request.instructions, /禁止联网/);
  assert.equal(Object.hasOwn(request, "tools"), false);
  assert.equal(result.answer, "10");
});

test("截断或失败的推理流不返回 active", async () => {
  for (const events of [
    [{ type: "response.output_text.delta", delta: "partial" }],
    [{ type: "response.failed", response: { status: "failed", error: { code: "model_error", message: "fixture failure" } } }],
  ]) {
    const network = createStudioNetwork({ env: {}, fetchImpl: async () => sseResponse(events) });
    await assert.rejects(network.probe({ access_token: "fixture" }), (error) => (
      ["upstream_incomplete", "model_error"].includes(error.code) && !error.requires_relogin
    ));
  }
});

test("恢复请求遵守 AbortSignal", async () => {
  const network = createStudioNetwork({ env: {} });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(network.releaseRecovery({ recovery_id: "fixture" }, { signal: controller.signal }),
    (error) => error.name === "AbortError");
});

test("refresh 映射标准 OAuth 字符串 error 并要求重新登录", async () => {
  const network = createStudioNetwork({
    env: { STUDIO_OPENAI_TOKEN_URL: "https://mock.test/token" },
    fetchImpl: async () => jsonResponse({
      error: "invalid_grant",
      error_description: "refresh token expired",
    }, 400),
  });
  await assert.rejects(
    network.refresh({ provider: "openai", refresh_token: "expired" }),
    (error) =>
      error.status === 400 &&
      error.code === "invalid_grant" &&
      error.requires_relogin === true &&
      error.message === "refresh token expired",
  );
});

test("MFA 白名单移除上游未知敏感字段，并拒绝短码 found", async () => {
  const network = createStudioNetwork({
    env: { STUDIO_MFA_UPSTREAM_URL: "https://mfa.test/api/v1/mfa" },
    fetchImpl: async () => jsonResponse({
      email: "x@example.test",
      code: "12",
      secret: "SECRET_FIXTURE",
      access_token: "AT_FIXTURE",
      password: "PW_FIXTURE",
    }),
  });
  const result = await network.lookup({ email: "x@example.test" });
  assert.deepEqual(result, {
    email: "x@example.test",
    code: "",
    period: 30,
    remaining_seconds: 30,
    found: false,
    source: "upstream",
    fetched_at: result.fetched_at,
  });
  assert.equal("secret" in result, false);
  assert.equal("access_token" in result, false);
  assert.equal("password" in result, false);
});

test("MFA 递归解析 data.results 和邮箱键映射", async () => {
  let requestCount = 0;
  const network = createStudioNetwork({
    env: { STUDIO_MFA_UPSTREAM_URL: "https://mfa.test/api/v1/mfa" },
    fetchImpl: async () => {
      requestCount += 1;
      return requestCount === 1
        ? jsonResponse({
          data: {
            results: [{ email: "nested@example.test", code: "123456" }],
          },
        })
        : jsonResponse({
          data: {
            "mapped@example.test": { code: "654321" },
          },
        });
    },
  });
  const nested = await network.lookup({ email: "nested@example.test" });
  assert.equal(nested.code, "123456");
  assert.equal(nested.found, true);
  const mapped = await network.lookup({ email: "mapped@example.test" });
  assert.equal(mapped.code, "654321");
  assert.equal(mapped.email, "mapped@example.test");
  assert.equal(mapped.found, true);
});

test("probe 解析多行 SSE 事件并合并 data 行", async () => {
  const network = createStudioNetwork({
    env: { STUDIO_PROBE_URL: "https://probe.test/v1/probe" },
    fetchImpl: async () => new Response(
      'data: {"status":\ndata: "active","answer":"ok","model":"fixture"}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    ),
  });
  const result = await network.probe({ access_token: "access" });
  assert.equal(result.status, "active");
  assert.equal(result.answer, "ok");
  assert.equal(result.model, "fixture");
});

test("probe 保留 NDJSON 完整事件序列并解析 response.completed", async () => {
  const network = createStudioNetwork({
    fetchImpl: async () => ndjsonResponse([
      { type: "response.output_text.delta", delta: "1" },
      { type: "response.output_text.delta", delta: "0" },
      { type: "response.completed", response: { model: "fixture", output_text: "10" } },
    ]),
  });
  const result = await network.probe({ access_token: "access" });
  assert.equal(result.answer, "10");
  assert.equal(result.model, "fixture");
});

test("默认 recovery TTL 覆盖 45.5 分钟测活与重登生命周期", async () => {
  let clock = 0;
  const calls = [];
  const network = createStudioNetwork({
    env: {
      STUDIO_PROBE_URL: "https://probe.test/v1/probe",
      STUDIO_PROBE_RECOVERY_URL: "https://probe.test/v1/recovery",
    },
    now: () => clock,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith("/recovery")) return jsonResponse({ released: true });
      return jsonResponse({ error: "invalid_token", error_description: "expired", recovery_id: "upstream-fixture-recovery" }, 401);
    },
  });
  let recoveryId;
  await assert.rejects(
    network.probe({ access_token: "expired" }, { clientId: "client-1" }),
    (error) => {
      recoveryId = error.recovery_id;
      return error.code === "auth_failed";
    },
  );
  clock = 45 * 60 * 1000 + 30 * 1000;
  const result = await network.releaseRecovery(
    { recovery_id: recoveryId },
    { clientId: "client-1" },
  );
  assert.deepEqual(result, { released: true, recovery_id: recoveryId });
  assert.equal(calls.at(-1), "https://probe.test/v1/recovery");
});

test("显式短 recovery TTL 仍会拒绝过期 owner", async () => {
  let clock = 0;
  const network = createStudioNetwork({
    env: {
      STUDIO_PROBE_URL: "https://probe.test/v1/probe",
      STUDIO_RECOVERY_TTL_MS: "1000",
    },
    now: () => clock,
    fetchImpl: async () => jsonResponse({
      error: { code: "auth_failed", message: "expired" },
    }, 401),
  });
  let recoveryId;
  await assert.rejects(
    network.probe({ access_token: "expired" }),
    (error) => {
      recoveryId = error.recovery_id;
      return error.code === "auth_failed";
    },
  );
  clock = 1001;
  await assert.rejects(
    network.releaseRecovery({ recovery_id: recoveryId }),
    (error) => error.code === "recovery_not_owned" && error.status === 403,
  );
});

test("MFA 支持 SHA3、10 位验证码和 300 秒周期", async () => {
  const timestamp = 300_000;
  const network = createStudioNetwork({
    now: () => timestamp,
    loadMfaSecret: async () => ({
      secret: "otpauth://totp/SHA3?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm=SHA3-256&digits=10&period=300",
    }),
    fetchImpl: async () => {
      throw new Error("不应调用上游");
    },
  });
  const result = await network.lookup({ email: "sha3@example.test" });
  assert.match(result.code, /^\d{10}$/);
  assert.equal(result.period, 300);
  assert.equal(result.found, true);
});

test("配置测活服务的 NDJSON result 载荷被正确展开", async () => {
  const network = createStudioNetwork({
    env: { STUDIO_PROBE_URL: "https://fixture.test/probe" },
    fetchImpl: async () => new Response([
      JSON.stringify({ type: "progress", status: "running" }),
      JSON.stringify({ type: "result", payload: { status: "active", answer: "10", model: "fixture-model" } }),
    ].join("\n"), { headers: { "content-type": "application/x-ndjson" } }),
  });
  const result = await network.probe({ access_token: "AT" }, { clientId: "fixture-client" });
  assert.equal(result.status, "active");
  assert.equal(result.answer, "10");
});

test("本机 recovery ID 映射回上游 ID，并保持客户端绑定", async () => {
  const releasedIds = [];
  const network = createStudioNetwork({
    env: {
      STUDIO_PROBE_URL: "https://fixture.test/probe",
      STUDIO_PROBE_RECOVERY_URL: "https://fixture.test/recovery",
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith("/recovery")) {
        releasedIds.push(JSON.parse(options.body).recovery_id);
        return jsonResponse({ released: true });
      }
      return jsonResponse({ error: {
        code: "auth_failed", message: "expired", recovery_id: "upstream-opaque-recovery",
      } }, 401);
    },
  });
  let id;
  await assert.rejects(network.probe({ access_token: "AT" }, { clientId: "client-one" }), (error) => {
    id = error.recovery_id;
    return id !== "upstream-opaque-recovery";
  });
  await assert.rejects(network.releaseRecovery({ recovery_id: id }, { clientId: "client-two" }), { code: "recovery_not_owned" });
  assert.deepEqual(releasedIds, []);
  assert.equal((await network.releaseRecovery({ recovery_id: id }, { clientId: "client-one" })).recovery_id, id);
  assert.deepEqual(releasedIds, ["upstream-opaque-recovery"]);
});
