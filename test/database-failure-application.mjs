import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

test("真实应用失去实例锁后停止后台工作，静态页面仍可使用", {
  timeout: 60_000,
  skip: !process.env.SUB_CONVERT_TEST_DATABASE_URL,
}, async (t) => {
  let active = 0;
  const f = await createAdminFixture({
    authorizationProxy: true,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      active += 1;
      let exited = false;
      child.kill = (signal) => {
        if (!exited) {
          exited = true;
          active -= 1;
          setImmediate(() => child.emit("close", null, signal));
        }
        return true;
      };
      return child;
    },
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
  });
  t.after(async () => {
    // 故障后元数据写入失败会作为关机错误返回，测试目录与 schema 仍必须清理。
    try { await f.close(); }
    catch (error) { assert.match(error.message, /资源清理失败/); }
  });
  const admin = f.client();
  assert.equal((await admin.login()).status, 200);
  assert.equal((await admin.request("/api/jobs", { email: "lock-loss@example.test" })).status, 201);
  await waitFor(() => active === 1);
  const locking = await f.pool.query(
    `SELECT a.pid FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
      WHERE l.locktype='advisory' AND l.granted AND a.application_name=$1`,
    [`fixture_${f.schema}`],
  );
  assert.equal(locking.rows.length, 1, "必须实际找到应用的专用锁连接");
  const terminated = await f.pool.query("SELECT pg_terminate_backend($1) AS terminated", [locking.rows[0].pid]);
  assert.equal(terminated.rows[0].terminated, true);
  await waitFor(() => !f.app.getState().backendReady && active === 0);
  assert.equal((await admin.request("/api/health/live")).status, 200);
  assert.equal((await admin.request("/api/health/ready")).status, 503);
  assert.equal((await admin.request("/api/jobs")).status, 503);
  assert.equal((await admin.request("/api/jobs", { email: "after-loss@example.test" })).status, 503);
  assert.equal((await admin.request("/")).status, 200);
  assert.equal((await admin.request("/admin")).status, 200);
  // 观察连接仍然可查询，不应让应用因此自动恢复或失去单实例保护。
  assert.equal((await f.pool.query("SELECT 1 AS value")).rows[0].value, 1);
  await delay(50);
  assert.equal(f.app.getState().backendReady, false);
  assert.equal(active, 0);
});

async function waitFor(check) {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error("等待数据库故障收尾超时");
}
