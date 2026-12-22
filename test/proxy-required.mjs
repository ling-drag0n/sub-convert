import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const DEFAULT_POOL = "http://default-{sid}:default-pass@default.fixture:8080";
const CUSTOM_POOL = "http://custom-{sid}:custom-pass@custom.fixture:8080";

test("协议入口缺代理或原生 HTTP 忽略代理时在网络请求前拒绝", async () => {
  const command = promisify(execFile);
  const base = [
    path.resolve("src/protocol-login.mjs"), "--email", "fixture@example.test",
    "--chatgpt-base", "http://127.0.0.1:1", "--auth-base", "http://127.0.0.1:1",
  ];
  const env = {
    ...process.env,
    SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID: "fixture-attempt",
    SUB_CONVERT_ENVIRONMENT_PROFILE_ID: "chrome146",
    TOSUB2_TLS_PROFILE: "chrome146",
    CHATGPT_PROXY_URL: "",
  };
  await assert.rejects(command(process.execPath, base, { env, windowsHide: true }),
    (error) => /PROXY_REQUIRED/.test(error.stderr));
  await assert.rejects(command(process.execPath, [...base, "--native-http"], {
    env: { ...env, CHATGPT_PROXY_URL: CUSTOM_POOL }, windowsHide: true,
  }), (error) => /PROXY_TRANSPORT_REQUIRED/.test(error.stderr));
});

async function fixture(t) {
  const starts = [];
  const app = await createAdminFixture({
    fingerprintCatalog: { list: async () => ["chrome146"] },
    spawnImpl(file, args, options) {
      starts.push({ proxy: options.env.CHATGPT_PROXY_URL, attempt: options.env.SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID });
      return spawn(file, args, options);
    },
  });
  t.after(() => app.close());
  const admin = app.client();
  assert.equal((await admin.login()).status, 200);
  const settings = async (integrations) => {
    const result = await admin.request("/api/admin/settings", { integrations }, { method: "PATCH" });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result;
  };
  return { ...app, client: () => app.client(), admin, starts, settings };
}

for (const [name, integrations] of [
  ["后台没有配置", {}],
  ["后台关闭但保存了代理", { proxyEnabled: false, proxyUrl: DEFAULT_POOL }],
  ["后台开启但代理为空", { proxyEnabled: true, proxyUrl: "" }],
]) {
  test(`${name}：不填代理拒绝任务，协议进程从未启动`, async (t) => {
    const { admin, starts, settings } = await fixture(t);
    await settings(integrations);
    const response = await admin.request("/api/jobs", { email: "required@example.test" });
    assert.equal(response.status, 400, JSON.stringify(response.data));
    assert.equal(response.data.code, "PROXY_REQUIRED");
    assert.match(response.data.error, /请填写授权代理/);
    assert.equal(starts.length, 0);
    const jobs = await admin.request("/api/jobs");
    assert.deepEqual(jobs.data.jobs, []);
  });
}

test("后台开启且非空：留空使用后台池，bootstrap 只返回状态", async (t) => {
  const { admin, starts, settings } = await fixture(t);
  await settings({ proxyEnabled: true, proxyUrl: DEFAULT_POOL });
  const bootstrap = await admin.request("/api/bootstrap");
  assert.equal(bootstrap.data.features.proxyAvailable, true);
  assert.equal(bootstrap.data.features.proxyEnabled, true);
  assert.equal(bootstrap.data.features.proxyRequired, true);
  assert.doesNotMatch(JSON.stringify(bootstrap.data), /default-pass|default\.fixture/);
  const response = await admin.request("/api/jobs", { email: "default@example.test", proxyUrl: null });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  await waitFor(() => starts.length === 1);
  assert.equal(starts[0].proxy, `${DEFAULT_POOL}/`);
  assert.ok(starts[0].attempt);
  assert.doesNotMatch(JSON.stringify(response.data), /default-pass|default\.fixture/);
});

test("管理员、Key、访客都能自填，且优先于后台池", async (t) => {
  const { admin, starts, settings, client } = await fixture(t);
  await settings({ proxyEnabled: true, proxyUrl: DEFAULT_POOL });
  assert.equal((await admin.request("/api/admin/settings", {
    policies: { authorization: "public" },
  }, { method: "PATCH" })).status, 200);
  const issued = await admin.request("/api/admin/keys", {
    name: "代理覆盖测试", modules: ["authorization"], maxConcurrency: 2,
  });
  const key = client();
  assert.ok([200, 201].includes((await key.key(issued.data.secret)).status));
  const guest = client();
  assert.ok([200, 201].includes((await guest.guest()).status));
  for (const [index, user] of [admin, key, guest].entries()) {
    const result = await user.request("/api/jobs", {
      email: `override-${index}@example.test`, proxyUrl: CUSTOM_POOL,
    });
    assert.equal(result.status, 201, JSON.stringify(result.data));
  }
  await waitFor(() => starts.length === 3);
  assert.ok(starts.every((item) => item.proxy === `${CUSTOM_POOL}/`));
  assert.equal(new Set(starts.map((item) => item.attempt)).size, 3);
});

test("后台关闭仍允许用户自填；非法自填不会退回后台池", async (t) => {
  const { admin, starts, settings } = await fixture(t);
  await settings({ proxyEnabled: false, proxyUrl: DEFAULT_POOL });
  const custom = await admin.request("/api/jobs", { email: "custom@example.test", proxyUrl: CUSTOM_POOL });
  assert.equal(custom.status, 201);
  await waitFor(() => starts.length === 1);
  assert.equal(starts[0].proxy, `${CUSTOM_POOL}/`);
  await settings({ proxyEnabled: true });
  const invalid = await admin.request("/api/jobs", { email: "invalid@example.test", proxyUrl: "not a proxy" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.code, "INVALID_PROXY_POOL");
  assert.equal(starts.length, 1);
});

test("后续操作留空可清除专用代理并使用后台池；默认池关闭时不启动", async (t) => {
  const { admin, starts, settings } = await fixture(t);
  const created = await admin.request("/api/jobs", {
    email: "operation@example.test", proxyUrl: CUSTOM_POOL,
  });
  assert.equal(created.status, 201);
  const id = created.data.job.id;
  await waitFor(async () => (await admin.request("/api/jobs")).data.jobs
    .some((job) => job.id === id && job.status === "completed"));
  const blocked = await admin.request(`/api/jobs/${id}/relogin`, { proxyUrl: null });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.data.code, "PROXY_REQUIRED");
  assert.equal(starts.length, 1);
  await settings({ proxyEnabled: true, proxyUrl: DEFAULT_POOL });
  const restarted = await admin.request(`/api/jobs/${id}/relogin`, { proxyUrl: null });
  assert.equal(restarted.status, 200, JSON.stringify(restarted.data));
  await waitFor(() => starts.length === 2);
  assert.equal(starts[1].proxy, `${DEFAULT_POOL}/`);
  assert.notEqual(starts[0].attempt, starts[1].attempt);
});

test("Studio 重登透传用户代理，未提供任何代理时也拒绝", async (t) => {
  const { admin, starts } = await fixture(t);
  const options = { headers: { "x-session-studio-client": crypto.randomUUID() } };
  const missing = await admin.request("/api/v1/relogin", {
    action: "start", email: "studio-missing@example.test", auth_mode: "password", password: "fixture-password",
  }, options);
  assert.equal(missing.status, 400, JSON.stringify(missing.data));
  assert.equal(missing.data.error.code, "PROXY_REQUIRED");
  assert.equal(starts.length, 0);
  const custom = await admin.request("/api/v1/relogin", {
    action: "start", email: "studio-proxy@example.test", auth_mode: "password", password: "fixture-password",
    proxy_url: CUSTOM_POOL,
  }, options);
  assert.equal(custom.status, 200, JSON.stringify(custom.data));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].proxy, `${CUSTOM_POOL}/`);
  const result = typeof custom.data === "string"
    ? custom.data.trim().split("\n").map((line) => JSON.parse(line)).find((item) => item.type === "result")?.payload
    : custom.data;
  assert.ok(result?.credential?.access_token, JSON.stringify(result));
});

async function waitFor(check) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(10);
  }
  throw new Error("代理测试等待协议进程超时");
}
