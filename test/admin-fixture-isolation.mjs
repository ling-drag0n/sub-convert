import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const endpoint = "http://127.0.0.1/fixture/oauth/token";
const refresh = { provider: "openai", refresh_token: "fixture-refresh-token" };

function okResponse() {
  return new Response(JSON.stringify({ access_token: "fixture-access-token" }), {
    status: 200, headers: { "content-type": "application/json" },
  });
}

const drivers = process.env.SUB_CONVERT_TEST_DRIVER
  ? [process.env.SUB_CONVERT_TEST_DRIVER]
  : ["sqlite", ...(process.env.SUB_CONVERT_TEST_DATABASE_URL ? ["postgres"] : [])];

for (const driver of drivers) {
  test(`${driver} 管理员 fixture 隔离 OAuth 锁，但保留本实例未知结果保护`, async (t) => {
    // 回归失败时也只会写入本测试拥有的目录，不碰用户的系统级刷新锁。
    const sharedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "fixture-oauth-locks-"));
    const previousRoot = process.env.SUB_CONVERT_OAUTH_LOCK_ROOT;
    process.env.SUB_CONVERT_OAUTH_LOCK_ROOT = sharedRoot;
    t.after(async () => {
      if (previousRoot === undefined) delete process.env.SUB_CONVERT_OAUTH_LOCK_ROOT;
      else process.env.SUB_CONVERT_OAUTH_LOCK_ROOT = previousRoot;
      await fs.rm(sharedRoot, { recursive: true, force: true });
    });

    let callsA = 0, callsB = 0;
    const first = await createAdminFixture({
      databaseDriver: driver,
      env: { STUDIO_OPENAI_TOKEN_URL: endpoint },
      fetchImpl: async (url) => {
        assert.equal(url, endpoint);
        callsA += 1;
        throw new Error("fixture transport interrupted after send");
      },
    });
    t.after(() => first.close());
    const second = await createAdminFixture({
      databaseDriver: driver,
      env: { STUDIO_OPENAI_TOKEN_URL: endpoint },
      fetchImpl: async (url) => {
        assert.equal(url, endpoint);
        callsB += 1;
        return okResponse();
      },
    });
    t.after(() => second.close());
    assert.notEqual(first.env.SUB_CONVERT_OAUTH_LOCK_ROOT, second.env.SUB_CONVERT_OAUTH_LOCK_ROOT);
    const a = first.client(), b = second.client();
    assert.equal((await a.login()).status, 200);
    assert.equal((await b.login()).status, 200);

    assert.ok((await a.request("/api/v1/token/refresh", refresh)).status >= 400);
    assert.equal(callsA, 1);
    const retry = await a.request("/api/v1/token/refresh", refresh);
    assert.equal(retry.status, 409);
    assert.equal(retry.data.error.code, "OAUTH_REFRESH_OUTCOME_UNKNOWN");
    assert.equal(callsA, 1, "未知结果不得再次发送相同刷新请求");
    assert.equal((await b.request("/api/v1/token/refresh", refresh)).status, 200);
    assert.equal(callsB, 1, "另一个 fixture 不继承前一实例的未决锁");
  });
}
