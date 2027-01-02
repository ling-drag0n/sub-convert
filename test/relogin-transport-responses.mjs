import assert from "node:assert/strict";
import test from "node:test";

import { startRelogin } from "../web/src/studio/api/relogin.mjs";
import { describeReloginFailure } from "../web/src/studio/domain/relogin-errors.mjs";

const EMAIL = "transport@example.test";
const PASSWORD = "TRANSPORT_FIXTURE_PASSWORD";
const TOKEN = "TRANSPORT_FIXTURE_TOKEN";

function response(body, { status = 200, contentType = "application/json" } = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": contentType },
  });
}

function candidate() {
  return {
    email: EMAIL,
    authMode: "password",
    password: PASSWORD,
  };
}

async function capture(fetchImpl, options = {}) {
  try {
    await startRelogin(candidate(), {
      fetchImpl,
      timeoutMs: 1000,
      ...options,
    });
    assert.fail("重登请求应失败");
  } catch (error) {
    return error;
  }
}

test("HTML 502 保留 invalid_response、HTTP 状态、格式与类型，且不泄漏响应正文", async () => {
  const error = await capture(async () => response(
    `<html><body>${EMAIL} ${PASSWORD} ${TOKEN}</body></html>`,
    { status: 502, contentType: "text/html; charset=utf-8" },
  ));

  assert.equal(error.code, "invalid_response");
  assert.equal(error.httpStatus, 502);
  assert.equal(error.diagnostics.http_status, 502);
  assert.equal(error.diagnostics.response_format, "html");
  assert.equal(error.diagnostics.content_type, "text/html; charset=utf-8");
  assert.doesNotMatch(JSON.stringify(error), new RegExp(`${EMAIL}|${PASSWORD}|${TOKEN}`));

  const failure = describeReloginFailure(error, [EMAIL, PASSWORD, TOKEN]);
  assert.equal(failure.code, "invalid_response");
  assert.equal(failure.responseFormatLabel, "网页");
  assert.match(JSON.stringify(failure), /502|text\/html|网页/);
  assert.doesNotMatch(JSON.stringify(failure), new RegExp(`${EMAIL}|${PASSWORD}|${TOKEN}`));
});

test("纯文本 502 归类为 invalid_response 并保留 HTTP/格式诊断", async () => {
  const error = await capture(async () => response(
    `gateway failure for ${EMAIL} ${TOKEN}`,
    { status: 502, contentType: "text/plain; charset=utf-8" },
  ));

  assert.equal(error.code, "invalid_response");
  assert.equal(error.httpStatus, 502);
  assert.equal(error.diagnostics.http_status, 502);
  assert.equal(error.diagnostics.response_format, "text");
  assert.equal(error.diagnostics.content_type, "text/plain; charset=utf-8");
  assert.doesNotMatch(JSON.stringify(error), new RegExp(`${EMAIL}|${TOKEN}`));
});

test("200 非法 JSON 明确报告响应格式错误，而不是 SyntaxError 或网络错误", async () => {
  const error = await capture(async () => response(
    '{"status":',
    { status: 200, contentType: "application/json" },
  ));

  assert.equal(error.code, "invalid_response");
  assert.equal(error.httpStatus, 200);
  assert.equal(error.diagnostics.http_status, 200);
  assert.equal(error.diagnostics.response_format, "json");
  assert.equal(error.diagnostics.content_type, "application/json");
  assert.notEqual(error.name, "SyntaxError");
});

test("结构化 JSON 错误保留服务端 code 与 retryAfterSeconds", async () => {
  const error = await capture(async () => response(JSON.stringify({
    error: {
      code: "queue_full",
      message: "任务队列已满",
      retryable: true,
      retry_after_seconds: 7,
    },
  }), { status: 429 }));

  assert.equal(error.code, "queue_full");
  assert.equal(error.httpStatus, 429);
  assert.equal(error.retryAfterSeconds, 7);
});

test("NDJSON progress/result 正常响应保持现有进度和结果合同", async () => {
  const progress = [];
  const result = await startRelogin(candidate(), {
    fetchImpl: async () => response([
      JSON.stringify({ type: "progress", status: "queued", stage: "queue" }),
      JSON.stringify({ type: "progress", status: "running", phase: "authorize" }),
      JSON.stringify({
        type: "result",
        payload: {
          status: "complete",
          credential: {
            access_token: "AT_FIXTURE",
            refresh_token: "RT_FIXTURE",
            id_token: "ID_FIXTURE",
          },
        },
      }),
      "",
    ].join("\n"), { contentType: "application/x-ndjson" }),
    timeoutMs: 1000,
    onProgress: (event) => progress.push(event),
  });

  assert.equal(result.status, "complete");
  assert.equal(result.credential.access_token, "AT_FIXTURE");
  assert.deepEqual(progress.map(({ status, stage, phase }) => ({ status, stage, phase })), [
    { status: "queued", stage: "queue", phase: "queue" },
    { status: "running", stage: "authorize", phase: "authorize" },
  ]);
});

test("真实 fetch 网络异常仍为网络类，AbortError 仍保持取消语义", async () => {
  const networkError = await capture(async () => {
    throw new TypeError("fetch failed");
  });
  assert.equal(networkError.code, "upstream_network_error");

  const abortError = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  const cancelled = await capture(async () => {
    throw abortError;
  });
  assert.equal(cancelled, abortError);
  assert.equal(cancelled.name, "AbortError");
  assert.equal(cancelled.code, undefined);
});
