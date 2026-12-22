import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

const enabled = Boolean(process.env.SUB_CONVERT_TEST_DATABASE_URL);

test("真实应用：权限矩阵、工作区隔离、下载、凭据和持久恢复", { timeout: 60_000, skip: !enabled }, async (t) => {
  const f = await createAdminFixture({ authorizationProxy: true });
  t.after(() => f.close());
  const visitor = f.client();
  assert.equal((await visitor.request("/")).status, 200);
  const bootstrap = await visitor.request("/api/bootstrap");
  assert.equal(bootstrap.data.identity.kind, "visitor");
  assert.equal("token" in bootstrap.data, false);
  assert.equal((await visitor.request("/api/jobs", { email: "shared@example.test" }, {
    headers: { "x-console-token": "legacy-token", authorization: "Bearer legacy-token" },
  })).status, 401);
  const admin = f.client();
  assert.equal((await admin.login()).status, 200);
  const addKey = async (name, modules) => {
    const response = await admin.request("/api/admin/keys", { name, modules, maxConcurrency: 2 });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return response.data;
  };
  const keyA = await addKey("工作区 A", ["authorization", "online_mfa", "account_setup", "token_refresh"]);
  const keyB = await addKey("工作区 B", ["authorization", "online_mfa"]);
  const a = f.client(), a2 = f.client(), b = f.client();
  assert.equal((await a.key(keyA.secret)).status, 200);
  await a2.key(keyA.secret); await b.key(keyB.secret);
  const passwordA = "fixture-password-for-a";
  const passwordB = "fixture-password-for-b";
  const first = await a.request("/api/jobs", { email: "shared@example.test", password: passwordA, totpSecret: "NB2W45DFOIZAQWER" });
  const second = await b.request("/api/jobs", { email: "shared@example.test", password: passwordB });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(second.status, 201, JSON.stringify(second.data));
  const idA = first.data.job.id, idB = second.data.job.id;
  assert.notEqual(idA, idB);
  await waitFor(async () => (await a.request("/api/jobs")).data.jobs[0]?.status === "completed");
  await waitFor(async () => (await b.request("/api/jobs")).data.jobs[0]?.status === "completed");
  const sameKey = await a2.request("/api/jobs");
  assert.equal(sameKey.data.jobs[0].id, idA);
  assert.equal("selection" in sameKey.data, false);
  assert.equal(sameKey.data.pagination.total, 1);
  assert.equal((await b.request(`/api/jobs/${idA}/logs`)).status, 404);
  assert.equal((await b.request(`/api/jobs/${idA}/download`)).status, 404);
  assert.equal((await b.request("/api/jobs/delete-batch", { ids: [idA] })).status, 404);
  assert.equal((await b.request("/api/jobs/download-batch", { ids: [idA, idB] })).status, 404);
  assert.equal((await a.request("/api/jobs/export-source", { ids: [idA] })).status, 403);
  assert.equal((await a.request("/api/jobs/cancel-all", {})).status, 403);
  assert.equal((await a.request(`/api/jobs/${idA}/retry`, {}, { omitCsrf: true })).status, 403);
  const download = await a.request(`/api/jobs/${idA}/download`);
  assert.equal(download.status, 200);
  assert.equal(download.data.accounts[0].credentials.email, "shared@example.test");
  assert.equal((await admin.request("/api/admin/jobs")).data.pagination.total, 2);
  const credentials = await f.pool.query("SELECT scope,sealed FROM app_credentials ORDER BY scope");
  const box = createSecretBox(f.key);
  const values = Object.fromEntries(credentials.rows.map((row) => [row.scope,
    box.open(JSON.parse(row.sealed), `credential:${row.scope}:shared@example.test`).password]));
  assert.equal(values[`key:${keyA.id}`], passwordA);
  assert.equal(values[`key:${keyB.id}`], passwordB);
  const mfaA = await a.request("/api/v1/mfa/lookup", { email: "shared@example.test" });
  const mfaB = await b.request("/api/v1/mfa/lookup", { email: "shared@example.test" });
  assert.equal(mfaA.data.found, true);
  assert.equal(mfaB.data.found, false, "另一 Key 不能回退读取同邮箱的本机密钥");
  const rawRows = JSON.stringify((await f.pool.query("SELECT payload,view,selection FROM app_jobs")).rows);
  assert.ok(!rawRows.includes(passwordA) && !rawRows.includes(passwordB));
  const settings = await admin.request("/api/admin/settings", {
    policies: { authorization: "public", probe: "off" },
    integrations: { sub2api: { baseUrl: "https://fixture.example.test", adminApiKey: "private-fixture-integration-key" } },
  }, { method: "PATCH" });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));
  assert.equal(JSON.stringify(settings.data).includes("private-fixture-integration-key"), false);
  const guest1 = f.client(), guest2 = f.client();
  await guest1.guest(); await guest2.guest();
  const g1 = await guest1.request("/api/jobs", { email: "shared@example.test" });
  const g2 = await guest2.request("/api/jobs", { email: "shared@example.test" });
  assert.equal(g1.status, 201); assert.equal(g2.status, 201);
  assert.notEqual(g1.data.job.id, g2.data.job.id);
  assert.equal((await guest1.request(`/api/jobs/${g2.data.job.id}/logs`)).status, 404);
  assert.equal((await admin.request("/api/v1/relogin/probe", {})).status, 403, "off 对管理员也生效");
  await waitFor(async () => (await guest1.request("/api/jobs")).data.jobs[0]?.status === "completed");
  await waitFor(async () => (await guest2.request("/api/jobs")).data.jobs[0]?.status === "completed");
  await f.restart();
  assert.equal((await a.request("/api/jobs")).data.jobs[0].id, idA);
  const persisted = await admin.request("/api/admin/settings");
  assert.equal(persisted.status, 200, JSON.stringify(persisted.data));
  assert.equal(persisted.data.integrations.sub2api.adminApiKey.configured, true);
  const setup = await a.request("/api/jobs", { email: "setup@example.test" });
  const setupId = setup.data.job.id;
  await waitFor(async () => (await a.request(`/api/jobs/${setupId}/download`)).status === 200);
  assert.equal((await a.request(`/api/jobs/${setupId}/setup-2fa`, {})).status, 200);
  await waitFor(async () => Boolean((await a.request(`/api/jobs/${setupId}/account-setup-result`)).data.totpSecret));
  const setupResult = await a.request(`/api/jobs/${setupId}/account-setup-result`);
  assert.equal(setupResult.data.totpSecret, "NB2W45DFOIZAQWER");
  assert.equal((await b.request(`/api/jobs/${setupId}/account-setup-result`)).status, 404);
  assert.equal(JSON.stringify((await a.request("/api/jobs")).data).includes("NB2W45DFOIZAQWER"), false);
  assert.equal((await a.request("/api/jobs/delete-batch", { ids: [idA] })).status, 200);
  assert.equal((await b.request(`/api/jobs/${idB}/download`)).status, 200);
});

test("真实应用：并发限额、跨 Key 邮箱互斥、撤权取消与同邮箱幂等", { timeout: 60_000, skip: !enabled }, async (t) => {
  const children = new Map();
  const activeEmails = new Map();
  let live = 0, maximum = 0;
  const f = await createAdminFixture({
    authorizationProxy: true,
    spawnImpl(_file, args, options) {
      assert.equal(options.env.DATABASE_URL, undefined);
      assert.equal(options.env.SUB_CONVERT_MASTER_KEY_FILE, undefined);
      assert.equal(options.env.SUB_CONVERT_ADMIN_PASSWORD, undefined);
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      live += 1; maximum = Math.max(maximum, live);
      const email = args[args.indexOf("--email") + 1];
      activeEmails.set(email, (activeEmails.get(email) || 0) + 1);
      assert.equal(activeEmails.get(email), 1, "跨 Key 同邮箱上游执行必须互斥");
      children.set(email, (children.get(email) || 0) + 1);
      let exited = false;
      child.kill = (signal) => {
        if (!exited) {
          exited = true; live -= 1;
          activeEmails.set(email, activeEmails.get(email) - 1);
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
  t.after(() => f.close());
  const admin = f.client(); await admin.login();
  await admin.request("/api/admin/settings", { limits: { protocol: 3, queue: 20, keyQueue: 10 } }, { method: "PATCH" });
  const key = (await admin.request("/api/admin/keys", { name: "限额", modules: ["authorization"], maxConcurrency: 1 })).data;
  const a = f.client(); await a.key(key.secret);
  const creations = await Promise.all(Array.from({ length: 100 }, () =>
    a.request("/api/jobs", { email: "one@example.test", password: "fixture-password" })));
  assert.ok(creations.every((item) => [200, 201].includes(item.status)));
  assert.equal(new Set(creations.map((item) => item.data.job.id)).size, 1);
  await a.request("/api/jobs", { email: "two@example.test" });
  await waitFor(() => live === 1);
  await delay(50);
  assert.equal(maximum, 1);
  const list = await a.request("/api/jobs");
  assert.equal(list.data.pagination.total, 2);
  const before = await f.pool.query("SELECT status,count(*)::int AS count FROM app_jobs GROUP BY status");
  assert.ok(before.rows.some((row) => row.status === "queued"));
  const keyB = (await admin.request("/api/admin/keys", { name: "其它工作区", modules: ["authorization"], maxConcurrency: 2 })).data;
  const b = f.client(); await b.key(keyB.secret);
  await b.request("/api/jobs", { email: "one@example.test" });
  await b.request("/api/jobs", { email: "unblocked@example.test" });
  await waitFor(() => live === 2);
  assert.equal(children.get("one@example.test"), 1);
  assert.equal(children.get("unblocked@example.test"), 1, "被占邮箱不应阻塞后面的其它邮箱");
  await admin.request(`/api/admin/keys/${key.id}`, { enabled: false }, { method: "PATCH" });
  await waitFor(() => children.get("one@example.test") === 2);
  assert.equal((await a.request("/api/jobs")).status, 401);
  const states = await f.pool.query("SELECT status FROM app_jobs WHERE scope=$1", [`key:${key.id}`]);
  assert.ok(states.rows.every((row) => row.status === "canceled"));
  assert.equal((await a.request("/api/auth/key-session", undefined, { method: "DELETE" })).status, 204);
  assert.equal((await a.request("/api/bootstrap")).data.identity.kind, "visitor");
  const expiring = (await admin.request("/api/admin/keys", {
    name: "到期", modules: ["authorization"], maxConcurrency: 1,
    expiresAt: new Date(Date.now() + 2_000).toISOString(),
  })).data;
  const c = f.client(); await c.key(expiring.secret);
  await c.request("/api/jobs", { email: "expire-one@example.test" });
  await c.request("/api/jobs", { email: "expire-two@example.test" });
  await waitFor(async () => {
    const rows = await f.pool.query("SELECT status FROM app_jobs WHERE scope=$1", [`key:${expiring.id}`]);
    return rows.rows.length === 2 && rows.rows.every((row) => row.status === "canceled");
  });
  assert.equal((await c.request("/api/jobs")).status, 401);
  await admin.request(`/api/admin/keys/${keyB.id}/rotate`, {});
  await waitFor(() => live === 0);
  assert.equal((await b.request("/api/jobs")).status, 401);
  await fs.access(path.join(f.directory, "jobs"));
});

test("真实应用：协议与网络共用 Key 并发，停用 Key 中止在途网络及排队任务", {
  timeout: 60_000, skip: !enabled,
}, async (t) => {
  let live = 0, outbound = 0, aborted = false;
  const f = await createAdminFixture({
    authorizationProxy: true,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      live += 1;
      let exited = false;
      child.kill = (signal) => {
        if (!exited) {
          exited = true; live -= 1;
          setImmediate(() => child.emit("close", null, signal));
        }
        return true;
      };
      return child;
    },
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      outbound += 1;
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(signal.reason || new DOMException("aborted", "AbortError"));
      }, { once: true });
    }),
  });
  t.after(() => f.close());
  const admin = f.client(); await admin.login();
  const key = (await admin.request("/api/admin/keys", {
    name: "共享并发", modules: ["authorization", "token_refresh"], maxConcurrency: 1,
  })).data;
  const client = f.client(); await client.key(key.secret);
  const first = await client.request("/api/jobs", { email: "protocol-slot@example.test" });
  await waitFor(() => live === 1);
  const refresh = { provider: "openai", refresh_token: "fixture-refresh-token" };
  assert.equal((await client.request("/api/v1/token/refresh", refresh)).status, 429);
  assert.equal(outbound, 0, "协议已占槽时不得调用外部接口");
  await client.request(`/api/jobs/${first.data.job.id}/cancel`, {});
  await waitFor(() => live === 0);
  const running = client.request("/api/v1/token/refresh", refresh);
  await waitFor(() => outbound === 1 && f.app.getState().networkActive === 1);
  const queued = await client.request("/api/jobs", { email: "behind-network@example.test" });
  assert.equal(queued.status, 201);
  await delay(50);
  assert.equal(live, 0, "网络已占槽时协议任务应排队");
  assert.equal((await client.request("/api/v1/token/refresh", refresh)).status, 429);
  assert.equal(outbound, 1);
  assert.equal((await admin.request(`/api/admin/keys/${key.id}`, { enabled: false }, { method: "PATCH" })).status, 200);
  const stopped = await running;
  assert.notEqual(stopped.status, 200);
  assert.equal(aborted, true);
  assert.equal(f.app.getState().networkActive, 0);
  assert.equal((await client.request("/api/jobs")).status, 401);
  const row = await f.pool.query("SELECT status FROM app_jobs WHERE id=$1", [queued.data.job.id]);
  assert.equal(row.rows[0].status, "canceled");
  assert.equal(live, 0);
});

async function waitFor(check, timeout = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error("等待应用状态超时");
}
