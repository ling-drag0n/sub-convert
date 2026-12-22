import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const protocolScript = path.resolve(import.meta.dirname, "mock-authorization-mode-protocol.mjs");
const clientHeaders = { "x-session-studio-client": "web-mode-fixture-client-00000001" };
const body = (email, mode, password = "FIXTURE_PASSWORD") => ({
  action: "start", email, auth_mode: "password", password,
  ...(mode ? { authorization_mode: mode } : {}),
});

async function start(client, input) {
  const response = await client.request("/api/v1/relogin", input, { headers: clientHeaders });
  const result = typeof response.data === "string"
    ? JSON.parse(response.data.trim().split("\n").at(-1)).payload
    : response.data;
  return { ...response, result };
}

async function settled(client, id) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const response = await client.request(`/api/jobs/${id}`);
    assert.equal(response.status, 200);
    if (["completed", "failed", "canceled"].includes(response.data.job.status)) return response.data.job;
    await delay(10);
  }
  throw new Error("fixture job did not finish");
}

async function fixture(t) {
  // API 集成测试使用独立静态根，不依赖或竞争正在构建的产品 dist。
  const webRoot = await fs.mkdtemp(path.join(os.tmpdir(), "web-authorization-api-"));
  await fs.mkdir(path.join(webRoot, "dist"));
  await fs.writeFile(path.join(webRoot, "dist", "index.html"), "<html><body>API fixture</body></html>");
  let value;
  t.after(async () => {
    try { await value?.close(); }
    finally {
      const relative = path.relative(os.tmpdir(), webRoot);
      assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
      await fs.rm(webRoot, { recursive: true, force: true });
    }
  });
  value = await createAdminFixture({
    databaseDriver: "sqlite",
    authorizationProxy: true,
    fingerprintCatalog: { list: async () => ["chrome146"] },
    protocolScript,
    webRoot,
  });
  const admin = value.client();
  assert.equal((await admin.login()).status, 200);
  return { value, admin };
}

test("真实队列支持 OAuth/Web 切换、原样批量下载、重启恢复和控制台重登", { timeout: 60_000 }, async (t) => {
  const { value, admin } = await fixture(t);
  const email = "mode-success@example.test";
  const initial = await start(admin, body(email));
  assert.equal(initial.result.status, "completed", JSON.stringify(initial.result));
  assert.equal(initial.result.authorization_mode, "oauth");
  const id = initial.result.job_id;

  const web = await start(admin, body(email, "web"));
  assert.equal(web.result.status, "completed", JSON.stringify(web.result));
  assert.equal(web.result.job_id, id);
  assert.equal(web.result.authorization_mode, "web");
  assert.equal(web.result.credential.refresh_token, undefined);
  assert.equal(web.result.credential.id_token, undefined);
  assert.deepEqual(web.result.web_session.session.unknown_session_field, { nested: [{ retained: true }] });
  assert.equal(web.result.web_session.cookies.length, 2);
  assert.deepEqual((await admin.request(`/api/jobs/${id}/download`)).data, web.result.web_session);

  const repeated = await start(admin, body(email));
  assert.equal(repeated.result.status, "completed", JSON.stringify(repeated.result));
  assert.equal(repeated.result.authorization_mode, "web", "未显式声明模式应保留已有 Web 模式");
  const rawWeb = repeated.result.web_session;
  assert.equal((await admin.request(`/api/jobs/${id}/regenerate`, {})).status, 409);
  const invalid = await start(admin, body(email, "invalid"));
  assert.equal(invalid.status, 400);

  const oauth = await start(admin, body("mode-oauth@example.test", "oauth"));
  assert.equal(oauth.result.status, "completed", JSON.stringify(oauth.result));
  const batch = await admin.request("/api/jobs/download-batch", { ids: [id, oauth.result.job_id] });
  assert.equal(batch.status, 200, JSON.stringify(batch.data));
  assert.equal(batch.data.type, "authorization-results");
  assert.equal(batch.data.results.length, 2);
  assert.deepEqual(batch.data.results.find((result) => result.type === "chatgpt-web-session"), rawWeb);
  assert.equal(batch.data.results.find((result) => result.type === "sub2api-data").accounts.length, 1);
  const list = await admin.request("/api/jobs");
  assert.equal(list.data.jobs.length, 2);
  for (const secret of [rawWeb.credentials.access_token, "fixture-web-cookie", "fixture-refresh-token"]) {
    assert.equal(JSON.stringify(list.data).includes(secret), false);
  }

  await value.restart();
  await admin.login();
  const restored = (await admin.request(`/api/jobs/${id}`)).data.job;
  assert.equal(restored.authorizationMode, "web");
  assert.equal(restored.resultAuthorizationMode, "web");
  assert.deepEqual((await admin.request(`/api/jobs/${id}/download`)).data, rawWeb);
  for (const workspaceId of ["unknown-workspace", ""]) {
    const invalidWorkspace = await admin.request(`/api/jobs/${id}/relogin`, {
      authorizationMode: "oauth", workspaceId,
    });
    assert.equal(invalidWorkspace.status, 400);
    assert.equal((await admin.request(`/api/jobs/${id}`)).data.job.authorizationMode, "web");
  }
  const relogin = await admin.request(`/api/jobs/${id}/relogin`, { authorizationMode: "oauth" });
  assert.equal(relogin.status, 200, JSON.stringify(relogin.data));
  assert.equal((await settled(admin, id)).resultAuthorizationMode, "oauth");
  assert.equal((await admin.request(`/api/jobs/${id}/download`)).data.type, "sub2api-data");

  const workspace = await start(admin, {
    action: "workspace", job_id: id, workspace_id: "workspace-b", authorization_mode: "web",
  });
  assert.equal(workspace.result.status, "completed", JSON.stringify(workspace.result));
  assert.equal(workspace.result.authorization_mode, "web");
  assert.equal(workspace.result.web_session.session.account_id, "workspace-b");
});

for (const [from, target, password] of [
  ["oauth", "web", "FAIL_WEB"],
  ["web", "oauth", "FAIL_OAUTH"],
]) {
  test(`${from} 切换 ${target} 失败和重启后仍能下载旧完整结果`, { timeout: 60_000 }, async (t) => {
    const { value, admin } = await fixture(t);
    const email = `mode-fail-${target}@example.test`;
    const initial = await start(admin, body(email, from, password));
    assert.equal(initial.result.status, "completed", JSON.stringify(initial.result));
    const id = initial.result.job_id;
    const old = (await admin.request(`/api/jobs/${id}/download`)).data;
    const failed = await start(admin, body(email, target, password));
    assert.equal(failed.result.status, "failed", JSON.stringify(failed.result));
    const job = (await admin.request(`/api/jobs/${id}`)).data.job;
    assert.equal(job.authorizationMode, target);
    assert.equal(job.resultAuthorizationMode, from);
    assert.equal(job.canDownload, true);
    assert.deepEqual((await admin.request(`/api/jobs/${id}/download`)).data, old);
    await value.restart();
    await admin.login();
    const restored = (await admin.request(`/api/jobs/${id}`)).data.job;
    assert.equal(restored.resultAuthorizationMode, from);
    assert.equal(restored.canDownload, true);
    assert.deepEqual((await admin.request(`/api/jobs/${id}/download`)).data, old);
    if (from === "web") {
      assert.equal(restored.canRegenerate, false, "旧 Web 结果不能触发 OAuth 刷新");
      assert.equal((await admin.request(`/api/jobs/${id}/regenerate`, {})).status, 409);
    }
  });
}

test("模式切换运行中拒绝再次切换，取消后保留旧已发布结果", { timeout: 60_000 }, async (t) => {
  const { admin } = await fixture(t);
  const email = "mode-cancel@example.test";
  const initial = await start(admin, body(email, "oauth", "SLOW_WEB"));
  assert.equal(initial.result.status, "completed", JSON.stringify(initial.result));
  const id = initial.result.job_id;
  const old = (await admin.request(`/api/jobs/${id}/download`)).data;
  const switching = await admin.request(`/api/jobs/${id}/relogin`, { authorizationMode: "web" });
  assert.equal(switching.status, 200, JSON.stringify(switching.data));
  const duplicate = await admin.request("/api/jobs", { email, authorizationMode: "oauth" });
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.data));
  assert.deepEqual((await admin.request(`/api/jobs/${id}/download`)).data, old);
  assert.equal((await admin.request(`/api/jobs/${id}/cancel`, {})).status, 200);
  assert.equal((await settled(admin, id)).status, "canceled");
  assert.deepEqual((await admin.request(`/api/jobs/${id}/download`)).data, old);
});
