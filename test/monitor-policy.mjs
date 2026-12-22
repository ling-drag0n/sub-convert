import assert from "node:assert/strict";
import test from "node:test";

import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const drivers = process.env.SUB_CONVERT_TEST_DRIVER === "sqlite"
  ? ["sqlite"]
  : ["postgres", "sqlite"];

const SUB2API_CONFIG = {
  baseUrl: "https://sub2api.fixture",
  adminApiKey: "fixture-admin-key",
  groupIds: [],
  proxyId: "",
  concurrency: 1,
  loadFactor: "",
  priority: "",
  modelWhitelist: "",
  codexFingerprintMode: "session",
  monitorEnabled: true,
};

for (const driver of drivers) {
  test(`${driver} Sub2API 巡检实际 enabled 受模块策略约束`, {
    timeout: 20_000,
  }, async () => {
    const calls = [];
    const fixture = await createAdminFixture({
      authorizationProxy: true,
      databaseDriver: driver,
      env: { SUB2API_MONITOR_INTERVAL_MS: "1000" },
      fetchImpl: async (url, options = {}) => {
        calls.push({ url: String(url), method: options.method || "GET" });
        return new Response(JSON.stringify({ data: { items: [], pages: 1 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    try {
      const admin = fixture.client();
      assert.equal((await admin.login()).status, 200, `${driver}: 管理员登录失败`);

      let response = await admin.request("/api/admin/settings", {
        policies: { sub2api_upload: "off" },
        integrations: { sub2api: SUB2API_CONFIG },
      }, { method: "PATCH" });
      assert.equal(response.status, 200, `${driver}: 集成配置保存失败`);
      assert.equal(
        response.data?.integrations?.sub2api?.monitorEnabled,
        true,
        `${driver}: requested monitorEnabled 不应被策略静默清除`,
      );

      response = await admin.request("/api/bootstrap");
      assert.equal(response.status, 200);
      assert.equal(response.data.modules.sub2api_upload, false);
      assert.equal(response.data.features.sub2apiMonitor, false);
      assert.equal(response.data.features.sourceExport, true);
      assert.equal(response.data.features.cancelAll, true);

      response = await admin.request("/api/sub2api/monitor");
      assert.equal(response.status, 200);
      assert.equal(response.data.enabled, false, `${driver}: off 时实际巡检必须暂停`);
      assert.equal(response.data.nextCheckAt, null);

      response = await admin.request("/api/sub2api/monitor/check", {});
      assert.equal(response.status, 403, `${driver}: off 时手动巡检必须拒绝`);
      assert.equal(response.data.code, "module_forbidden");

      response = await admin.request("/api/sub2api/monitor", { enabled: true });
      assert.equal(response.status, 403, `${driver}: off 时启用巡检必须拒绝`);
      assert.equal(response.data.code, "module_forbidden");

      response = await admin.request("/api/sub2api/monitor", { enabled: false });
      assert.equal(response.status, 200, `${driver}: 管理员应能关闭巡检`);
      assert.equal(response.data.enabled, false);

      await new Promise((resolve) => setTimeout(resolve, 1_200));
      assert.equal(calls.length, 0, `${driver}: off 时不应触发上游请求`);

      // 重新保存 requested=true 后重启，验证 off 状态不会因恢复流程偷偷启动。
      response = await admin.request("/api/admin/settings", {
        policies: { sub2api_upload: "off" },
        integrations: { sub2api: SUB2API_CONFIG },
      }, { method: "PATCH" });
      assert.equal(response.status, 200);
      await fixture.restart();

      const restartedAdmin = fixture.client();
      assert.equal((await restartedAdmin.login()).status, 200);
      response = await restartedAdmin.request("/api/sub2api/monitor");
      assert.equal(response.status, 200);
      assert.equal(response.data.enabled, false, `${driver}: 重启后 off 不得恢复巡检`);
      assert.equal(response.data.nextCheckAt, null);
      response = await restartedAdmin.request("/api/bootstrap");
      assert.equal(response.data.features.sub2apiMonitor, false);

      // 开启策略且 requested=true 后，巡检恢复并真正进入本地 fetch fixture。
      calls.length = 0;
      response = await restartedAdmin.request("/api/admin/settings", {
        policies: { sub2api_upload: "public" },
      }, { method: "PATCH" });
      assert.equal(response.status, 200);
      response = await restartedAdmin.request("/api/sub2api/monitor");
      assert.equal(response.status, 200);
      assert.equal(response.data.enabled, true, `${driver}: 开启策略后巡检应恢复`);
      assert.ok(response.data.nextCheckAt);
      await waitFor(() => calls.length > 0, 4_000);
      assert.ok(
        calls.every(({ url }) => url.startsWith("https://sub2api.fixture/")),
        `${driver}: 上游请求必须命中本地 fixture`,
      );

      // 无论策略如何，guest/key 都不能操作管理员巡检。
      const guest = fixture.client();
      assert.equal((await guest.guest()).status, 201);
      response = await guest.request("/api/sub2api/monitor");
      assert.equal(response.status, 403);

      const createdKey = await restartedAdmin.request("/api/admin/keys", {
        name: `monitor-policy-${driver}`,
        modules: ["sub2api_upload"],
        expiresAt: null,
        maxConcurrency: 1,
      });
      assert.equal(createdKey.status, 201);
      const key = fixture.client();
      assert.equal((await key.key(createdKey.data.secret)).status, 200);
      response = await key.request("/api/sub2api/monitor");
      assert.equal(response.status, 403);

      // authorization=off 不应误伤管理员历史导出/取消能力展示。
      response = await restartedAdmin.request("/api/admin/settings", {
        policies: { authorization: "off" },
        integrations: { sub2api: { monitorEnabled: false } },
      }, { method: "PATCH" });
      assert.equal(response.status, 200);
      response = await restartedAdmin.request("/api/bootstrap");
      assert.equal(response.data.modules.authorization, false);
      assert.equal(response.data.features.sourceExport, true);
      assert.equal(response.data.features.cancelAll, true);
    } finally {
      await fixture.close();
    }
  });
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("等待本地 Sub2API fixture 请求超时");
}
