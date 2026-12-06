import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { refreshCredential } from "../web/src/studio/api/refresh.mjs";
import { lookupMfaCodes } from "../web/src/studio/api/mfa.mjs";
import { clearLegacyMfaStorage, resetBrowserCache } from "../web/src/studio/api/browser-privacy.mjs";
import { mapConcurrentSettled } from "../web/src/studio/lib/map-concurrent.mjs";

const credential = {
  provider: "openai", accountType: "oauth", refreshToken: "RT_FIXTURE",
};

test("刷新请求层只发送领域合同允许的字段", async () => {
  let request;
  const result = await refreshCredential(credential, {
    fetchImpl: async (path, options) => {
      request = { path, ...options };
      return Response.json({ access_token: "AT_FIXTURE" });
    },
  });
  assert.equal(result.access_token, "AT_FIXTURE");
  assert.equal(request.path, "/api/v1/token/refresh");
  assert.deepEqual(JSON.parse(request.body), { provider: "openai", refresh_token: "RT_FIXTURE" });
  assert.equal(request.headers["X-Session-Studio-Refresh"], "1");
});

test("读取刷新结果期间取消，不会将已返回的凭据交给页面", async () => {
  const controller = new AbortController();
  await assert.rejects(refreshCredential(credential, {
    signal: controller.signal,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        controller.abort();
        return { access_token: "AT_FIXTURE" };
      },
    }),
  }), { name: "AbortError" });
});

test("MFA 请求归一化邮箱并保持 found:false 合同", async () => {
  let body;
  const result = await lookupMfaCodes(["ALICE@example.test", "alice@example.test"], {
    now: 1000,
    fetchImpl: async (path, options) => {
      assert.equal(path, "/api/v1/mfa/lookup");
      body = JSON.parse(options.body);
      return Response.json({ email: "alice@example.test", code: "123456", found: false });
    },
  });
  assert.deepEqual(body, { email: "alice@example.test" });
  assert.equal(result.length, 1);
  assert.equal(result[0].found, false);
  assert.equal(result[0].fetchedAt, 1000);
});

test("MFA 非 JSON 与取消响应明确失败，不伪造空结果成功", async () => {
  await assert.rejects(lookupMfaCodes(["alice@example.test"], {
    fetchImpl: async () => new Response("<html>invalid</html>"),
  }), /无效响应/);
  const controller = new AbortController();
  await assert.rejects(lookupMfaCodes(["alice@example.test"], {
    signal: controller.signal,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        controller.abort();
        return { code: "123456" };
      },
    }),
  }), { name: "AbortError" });
});

test("浏览器隐私适配器逐项清理键，网络清理失败不会影响页面", async () => {
  const removed = [];
  const result = clearLegacyMfaStorage({
    removeItem(key) {
      removed.push(key);
      if (key.includes("accounts")) throw new Error("fixture storage failure");
    },
    getItem: () => null,
  });
  assert.equal(result, false);
  assert.deepEqual(removed, [
    "session-studio:mfa-accounts:v1",
    "session-studio:mfa-online-favorites:v1",
    "sub-convert.sms-provider-settings-v1",
    "sub-convert.mail-request-settings-v1",
    "sub-convert.sub2api-upload-settings-v1",
    "sub-convert.account-proxy-v1",
    "sub-convert.luban-api-key",
    "sub-convert.luban-service-id",
  ]);
  let request;
  resetBrowserCache(async (path, options) => {
    request = { path, options };
    throw new Error("fixture offline");
  });
  await Promise.resolve();
  assert.equal(request.path, "/privacy-reset");
  assert.equal(request.options.keepalive, true);
});

test("批处理并发受限，保留原始顺序和每项失败", async () => {
  let active = 0;
  let maximum = 0;
  const results = await mapConcurrentSettled([0, 1, 2, 3], async (value) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await delay(value % 2 ? 1 : 5);
    active -= 1;
    if (value === 2) throw new Error("fixture rejected");
    return value * 10;
  }, 2);
  assert.equal(maximum, 2);
  assert.deepEqual(results.map(({ status }) => status), ["fulfilled", "fulfilled", "rejected", "fulfilled"]);
  assert.deepEqual(results.filter(({ status }) => status === "fulfilled").map(({ value }) => value), [0, 10, 30]);
  assert.equal(results[2].reason.message, "fixture rejected");
});
