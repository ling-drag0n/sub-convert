import assert from "node:assert/strict";
import test from "node:test";
import { createDatabaseMonitorStore } from "../src/console/infrastructure/database-monitor-store.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

test("Sub2API 监控状态写入数据库密文，不泄露状态内容", async () => {
  const calls = [];
  const database = {
    async query(text, values) {
      calls.push({ text: String(text), values });
      return { rows: [] };
    },
  };
  const secrets = createSecretBox(Buffer.alloc(32, 0x42));
  const store = createDatabaseMonitorStore({
    database,
    secrets,
    getConfig: () => ({ monitorEnabled: true, baseUrl: "http://sub2api.test" }),
  });
  await store.save({ state: { checked: 3, error: "fixture" }, updatedAt: "2026-12-06T00:00:00.000Z" });
  const insert = calls.find(({ text }) => text.includes("INSERT INTO app_integration_state"));
  assert.ok(insert);
  assert.equal(JSON.stringify(insert.values).includes("fixture"), false);
  await store.close();
});

test("Sub2API 监控状态读取时合并当前配置并反序列化密文", async () => {
  const secrets = createSecretBox(Buffer.alloc(32, 0x43));
  const sealed = secrets.seal({
    state: { checked: 4, started: 1 },
    updatedAt: "2026-12-06T00:00:00.000Z",
  }, "sub2api-monitor");
  const database = {
    async query(text) {
      assert.match(String(text), /SELECT sealed FROM app_integration_state/);
      return { rows: [{ sealed: JSON.stringify(sealed) }] };
    },
  };
  const store = createDatabaseMonitorStore({
    database,
    secrets,
    getConfig: () => ({ monitorEnabled: true, groupIds: [7] }),
  });
  assert.deepEqual(await store.load(), {
    state: { checked: 4, started: 1 },
    config: { monitorEnabled: true, groupIds: [7] },
    enabled: true,
  });
});

test("Sub2API 监控状态清除使用固定名称", async () => {
  let call;
  const store = createDatabaseMonitorStore({
    database: {
      async query(text, values) {
        call = { text: String(text), values };
        return { rows: [] };
      },
    },
    secrets: createSecretBox(Buffer.alloc(32, 0x44)),
    getConfig: () => null,
  });
  await store.clear();
  assert.match(call.text, /DELETE FROM app_integration_state/);
  assert.deepEqual(call.values, ["sub2api-monitor"]);
});
