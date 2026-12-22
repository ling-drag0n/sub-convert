import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

test("管理端批量命令复用真实任务生命周期，逐项失败不误伤未选任务", {
  timeout: 60_000,
}, async (t) => {
  const children = [];
  const fixture = await createAdminFixture({
    databaseDriver: "sqlite", authorizationProxy: true,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      let exited = false;
      child.kill = (signal) => {
        if (!exited) {
          exited = true;
          setImmediate(() => child.emit("close", null, signal));
        }
        return true;
      };
      children.push(child);
      return child;
    },
  });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const create = async (email) => {
    const response = await admin.request("/api/jobs", { email });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data.job.id;
  };
  const first = await create("batch-first@example.test");
  const second = await create("batch-unselected@example.test");
  const detail = async (id) => (await admin.request(`/api/jobs/${id}`)).data.job;
  const active = async (id) => ["starting", "working"].includes((await detail(id)).status);
  await waitFor(async () => children.length === 2 && await active(first) && await active(second));
  children.forEach((child) => child.stdout.emit("data", Buffer.from("batch-original-log\n")));

  const cancel = await admin.request("/api/admin/jobs/bulk", {
    action: "cancel", ids: [first, "missing-task-id"],
  });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.data.succeeded, 1);
  assert.equal(cancel.data.failed, 1);
  assert.equal(cancel.data.results.find((item) => item.id === "missing-task-id").status, 404);
  await waitFor(async () => (await detail(first)).status === "canceled");
  assert.equal(await active(second), true);

  const clear = await admin.request("/api/admin/jobs/bulk", {
    action: "clear-logs", ids: [second],
  });
  assert.equal(clear.status, 200);
  assert.equal(clear.data.succeeded, 1);
  assert.equal((await admin.request(`/api/jobs/${second}/logs`)).data.logs, "");
  assert.match((await admin.request(`/api/jobs/${first}/logs`)).data.logs, /batch-original-log/);
  children[1].stdout.emit("data", Buffer.from("batch-after-clear\n"));
  assert.match((await admin.request(`/api/jobs/${second}/logs`)).data.logs, /batch-after-clear/);

  const retry = await admin.request("/api/admin/jobs/bulk", {
    action: "retry", ids: [first, second],
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.succeeded, 1);
  assert.equal(retry.data.failed, 1);
  assert.equal(retry.data.results.find((item) => item.id === second).status, 409);
  await waitFor(async () => await active(first));
  assert.equal((await detail(first)).attempt, 2);
  assert.equal((await detail(second)).attempt, 1);

  assert.equal((await admin.request("/api/admin/jobs/bulk", {
    action: "cancel", ids: [first],
  })).data.succeeded, 1);
  await waitFor(async () => (await detail(first)).status === "canceled");
  const relogin = await admin.request("/api/admin/jobs/bulk", {
    action: "relogin", ids: [first, second],
  });
  assert.equal(relogin.status, 200);
  assert.equal(relogin.data.succeeded, 1);
  assert.equal(relogin.data.failed, 1);
  assert.equal(relogin.data.results.find((item) => item.id === second).status, 409);
  await waitFor(async () => await active(first));
  assert.equal((await detail(first)).attempt, 3);
  assert.equal((await detail(second)).attempt, 1);
});

test("管理员跨 Key 批量重试按任务所属工作区检查排队额度", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({
    databaseDriver: "sqlite", authorizationProxy: true,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      let exited = false;
      child.kill = (signal) => {
        if (!exited) {
          exited = true;
          setImmediate(() => child.emit("close", null, signal));
        }
        return true;
      };
      return child;
    },
  });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  assert.equal((await admin.request("/api/admin/settings", {
    limits: { protocol: 1, keyQueue: 1 },
  }, { method: "PATCH" })).status, 200);
  const blocker = await admin.request("/api/jobs", { email: "queue-blocker@example.test" });
  assert.equal(blocker.status, 201);
  await waitFor(async () => {
    const response = await admin.request(`/api/jobs/${blocker.data.job.id}`);
    return ["starting", "working"].includes(response.data.job.status);
  });
  const key = await admin.request("/api/admin/keys", {
    name: "队列归属测试", modules: ["authorization"], maxConcurrency: 1,
  });
  assert.equal(key.status, 201);
  const owner = fixture.client();
  assert.equal((await owner.key(key.data.secret)).status, 200);
  const ids = [];
  for (const email of ["queue-one@example.test", "queue-two@example.test"]) {
    const created = await owner.request("/api/jobs", { email });
    assert.equal(created.status, 201);
    ids.push(created.data.job.id);
    assert.equal((await owner.request(`/api/jobs/${created.data.job.id}/cancel`, {})).status, 200);
  }
  const firstRetry = await admin.request("/api/admin/jobs/bulk", {
    action: "retry", ids: [ids[0]],
  });
  assert.equal(firstRetry.data.succeeded, 1);
  const result = await admin.request("/api/admin/jobs/bulk", {
    action: "retry", ids: [ids[1]],
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.succeeded, 0, JSON.stringify(result.data));
  assert.equal(result.data.failed, 1);
  assert.equal(result.data.results.find((item) => !item.ok).status, 429);
  const remaining = await owner.request("/api/jobs");
  assert.equal(remaining.data.jobs.filter((job) => job.status === "queued").length, 1);
  assert.equal(remaining.data.jobs.filter((job) => job.status === "canceled").length, 1);
});

async function waitFor(predicate) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(10);
  }
  throw new Error("本地批量任务状态等待超时");
}
