import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const protocolScript = path.resolve(import.meta.dirname, "mock-workspace-protocol.mjs");
const clientHeaders = { "x-session-studio-client": "workspace-fixture-client-00000001" };
const initialBody = (email) => ({
  action: "start", email, auth_mode: "password", password: "WORKSPACE_FIXTURE_PASSWORD",
});
const claims = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));

async function post(client, body, options = {}) {
  const response = await client.request("/api/v1/relogin", body, {
    ...options,
    headers: { ...clientHeaders, ...options.headers },
  });
  if (typeof response.data !== "string") return { ...response, result: response.data };
  const events = response.data.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.type === "result").length, 1);
  return { ...response, result: events.at(-1).payload };
}

test("空间切换沿用权限、加密资料、队列和同一任务，成功才替换结果", { timeout: 60_000 }, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true, protocolScript });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);

  const initial = await post(admin, initialBody("workspace-normal@example.test"));
  assert.equal(initial.result.status, "completed", JSON.stringify(initial.result));
  const id = initial.result.job_id;
  assert.equal(initial.result.workspace_id, "workspace-a");
  assert.equal(initial.result.workspaces.length, 3);
  assert.deepEqual(Object.keys(initial.result.workspaces[0]).sort(), ["id", "kind", "name"]);

  const unknown = await post(admin, { action: "workspace", job_id: id, workspace_id: "unknown" });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.result));
  const noCsrf = await post(admin, { action: "workspace", job_id: id, workspace_id: "workspace-personal" }, { omitCsrf: true });
  assert.equal(noCsrf.status, 403);

  const key = await admin.request("/api/admin/keys", { name: "其他工作区", modules: ["authorization"] });
  assert.equal(key.status, 201);
  const foreign = fixture.client();
  assert.equal((await foreign.key(key.data.secret)).status, 200);
  const crossScope = await post(foreign, { action: "workspace", job_id: id, workspace_id: "workspace-personal" });
  assert.equal(crossScope.status, 404);

  const switched = await post(admin, { action: "workspace", job_id: id, workspace_id: "workspace-personal" });
  assert.equal(switched.result.status, "completed", JSON.stringify(switched.result));
  assert.equal(switched.result.job_id, id);
  assert.equal(switched.result.workspace_id, "workspace-personal");
  assert.equal(switched.result.credential.account_id, "workspace-personal");
  assert.notEqual(claims(switched.result.credential.access_token).jti, claims(initial.result.credential.access_token).jti);
  assert.notEqual(claims(switched.result.credential.access_token).sid, claims(initial.result.credential.access_token).sid);

  const list = await admin.request("/api/jobs");
  assert.equal(list.data.jobs.length, 1);
  assert.equal(list.data.jobs[0].workspaceId, "workspace-personal");
  assert.equal(list.data.jobs[0].workspaces.length, 3);
  assert.equal(JSON.stringify(list.data).includes("WORKSPACE_FIXTURE_PASSWORD"), false);
  const downloaded = await admin.request(`/api/jobs/${id}/download`);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.data.accounts[0].credentials.chatgpt_account_id, "workspace-personal");

  await fixture.restart();
  assert.equal((await admin.login()).status, 200);
  const restored = await admin.request(`/api/jobs/${id}`);
  assert.equal(restored.data.job.workspaceId, "workspace-personal");
  assert.equal(restored.data.job.workspaces.length, 3);
  const switchedAgain = await post(admin, { action: "workspace", job_id: id, workspace_id: "workspace-b" });
  assert.equal(switchedAgain.result.status, "completed", JSON.stringify(switchedAgain.result));
  assert.equal(switchedAgain.result.credential.account_id, "workspace-b");
  const refreshing = await admin.request(`/api/jobs/${id}/regenerate`, {});
  assert.equal(refreshing.status, 200, JSON.stringify(refreshing.data));
  for (let count = 0; count < 100; count += 1) {
    const refreshed = (await admin.request(`/api/jobs/${id}`)).data.job;
    if (refreshed.status === "completed") {
      assert.equal(refreshed.workspaceId, "workspace-b");
      assert.equal(refreshed.requestedWorkspaceId, "workspace-b");
      break;
    }
    assert.notEqual(count, 99, JSON.stringify(refreshed));
    assert.notEqual(refreshed.status, "failed", JSON.stringify(refreshed));
    await delay(10);
  }
});

test("普通重登不继承上次显式空间目标，回到上游默认空间", { timeout: 60_000 }, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true, protocolScript });
  t.after(() => fixture.close());
  const admin = fixture.client();
  await admin.login();
  const email = "workspace-default-reset@example.test";

  const initial = await post(admin, initialBody(email));
  assert.equal(initial.result.status, "completed", JSON.stringify(initial.result));
  const id = initial.result.job_id;
  assert.equal(initial.result.workspace_id, "workspace-a");

  const explicit = await post(admin, { action: "workspace", job_id: id, workspace_id: "workspace-b" });
  assert.equal(explicit.result.status, "completed", JSON.stringify(explicit.result));
  assert.equal(explicit.result.workspace_id, "workspace-b");
  assert.equal(explicit.result.credential.account_id, "workspace-b");

  const defaultRelogin = await post(admin, initialBody(email));
  assert.equal(defaultRelogin.result.status, "completed", JSON.stringify(defaultRelogin.result));
  assert.equal(defaultRelogin.result.job_id, id);
  assert.equal(defaultRelogin.result.workspace_id, "workspace-a");
  assert.equal(defaultRelogin.result.credential.account_id, "workspace-a");

  const explicitRelogin = await post(admin, { ...initialBody(email), account_id: "workspace-b" });
  assert.equal(explicitRelogin.result.status, "completed", JSON.stringify(explicitRelogin.result));
  assert.equal(explicitRelogin.result.job_id, id);
  assert.equal(explicitRelogin.result.workspace_id, "workspace-b");
  assert.equal(explicitRelogin.result.credential.account_id, "workspace-b");
});

for (const [scenario, reason] of [
  ["fail", "上游失败"],
  ["wrong", "结果真实账号与请求空间不符"],
]) {
  test(`空间切换${reason}时保留原有效结果与空间信息`, { timeout: 60_000 }, async (t) => {
    const fixture = await createAdminFixture({ authorizationProxy: true, protocolScript });
    t.after(() => fixture.close());
    const admin = fixture.client();
    await admin.login();
    const initial = await post(admin, initialBody(`workspace-${scenario}@example.test`));
    assert.equal(initial.result.status, "completed", JSON.stringify(initial.result));
    const id = initial.result.job_id;
    const before = await admin.request(`/api/jobs/${id}/download`);
    const switched = await post(admin, { action: "workspace", job_id: id, workspace_id: "workspace-b" });
    assert.equal(switched.result.status, "failed", JSON.stringify(switched.result));
    const job = (await admin.request(`/api/jobs/${id}`)).data.job;
    assert.equal(job.canDownload, true);
    assert.equal(job.workspaceId, "workspace-a");
    assert.equal(job.workspaces.length, 3);
    assert.deepEqual((await admin.request(`/api/jobs/${id}/download`)).data, before.data);
    await fixture.restart();
    await admin.login();
    const restored = (await admin.request(`/api/jobs/${id}`)).data.job;
    assert.equal(restored.canDownload, true);
    assert.equal(restored.workspaceId, "workspace-a");
    assert.deepEqual((await admin.request(`/api/jobs/${id}/download`)).data, before.data);
  });
}

test("空间切换运行中拒绝重复提交，取消后旧结果仍可下载", { timeout: 60_000 }, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true, protocolScript });
  t.after(() => fixture.close());
  const admin = fixture.client();
  await admin.login();
  const initial = await post(admin, initialBody("workspace-slow@example.test"));
  assert.equal(initial.result.status, "completed", JSON.stringify(initial.result));
  const id = initial.result.job_id;
  const pending = post(admin, { action: "workspace", job_id: id, workspace_id: "workspace-b" });
  for (let count = 0; count < 100; count += 1) {
    const job = (await admin.request(`/api/jobs/${id}`)).data.job;
    if (!["completed", "failed", "canceled"].includes(job.status)) break;
    assert.notEqual(count, 99, "空间切换没有进入运行态");
    await delay(10);
  }
  const duplicate = await post(admin, { action: "workspace", job_id: id, workspace_id: "workspace-personal" });
  assert.equal(duplicate.status, 409);
  assert.equal((await admin.request(`/api/jobs/${id}/cancel`, {})).status, 200);
  assert.equal((await pending).result.status, "failed");
  const job = (await admin.request(`/api/jobs/${id}`)).data.job;
  assert.equal(job.canDownload, true);
  assert.equal(job.workspaceId, "workspace-a");
  assert.equal((await admin.request(`/api/jobs/${id}/download`)).data.accounts[0].credentials.chatgpt_account_id, "workspace-a");
});

test("空间切换的邮箱挑战沿用原任务、目标和页面绑定，可原地续传", { timeout: 60_000 }, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true, protocolScript });
  t.after(() => fixture.close());
  const admin = fixture.client();
  await admin.login();
  const initial = await post(admin, initialBody("workspace-email@example.test"));
  assert.equal(initial.result.status, "completed", JSON.stringify(initial.result));
  const id = initial.result.job_id;
  const switched = await post(admin, { action: "workspace", job_id: id, workspace_id: "workspace-b" });
  assert.equal(switched.result.status, "challenge_required", JSON.stringify(switched.result));
  assert.equal(switched.result.challenge.type, "email_otp");
  assert.equal(switched.result.job_id, id);
  assert.equal((await admin.request(`/api/jobs/${id}/download`)).data.accounts[0].credentials.chatgpt_account_id, "workspace-a");
  const challengeId = switched.result.challenge.id;
  const stranger = await post(admin, {
    action: "resume", challenge_id: challengeId, email_code: "123456",
  }, { headers: { "x-session-studio-client": "workspace-another-client-00000001" } });
  assert.equal(stranger.status, 410);
  const resumed = await post(admin, { action: "resume", challenge_id: challengeId, email_code: "123456" });
  assert.equal(resumed.result.status, "completed", JSON.stringify(resumed.result));
  assert.equal(resumed.result.workspace_id, "workspace-b");
  assert.equal(resumed.result.credential.account_id, "workspace-b");
  assert.equal(resumed.result.job_id, id);
});
