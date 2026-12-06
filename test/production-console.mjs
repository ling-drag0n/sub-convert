import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createDatabaseFixture,
  seedAdminAccount,
  seedPublicAccess,
  writeMasterKeyFile,
} from "./helpers/database-fixture.mjs";
import { createSessionClient } from "./helpers/admin-fixture.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("生产控制台提供真实构建产物，并使用 Cookie Session 保护业务 API", { timeout: 30_000 }, async (t) => {
  const builtHtml = await fs.readFile(path.join(projectRoot, "web", "dist", "index.html"), "utf8");
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-production-"));
  const databaseFixture = await createDatabaseFixture(null, { startDatabase: false });
  await seedPublicAccess(databaseFixture.pool);
  await seedAdminAccount(databaseFixture.pool);
  await databaseFixture.releaseSetup();
  const masterKeyFile = await writeMasterKeyFile(outputRoot, databaseFixture.masterKey);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const childEnv = {
    ...process.env,
    ...databaseFixture.env,
    SUB_CONVERT_MASTER_KEY_FILE: masterKeyFile,
    ONBOARDING_OUTPUT_ROOT: outputRoot,
  };
  delete childEnv.ONBOARDING_ACCESS_TOKEN;
  const child = spawn(process.execPath, [
    path.join(projectRoot, "test", "console-test-entry.mjs"),
    "--production", "--host", "127.0.0.1", "--port", String(port),
  ], {
    cwd: projectRoot,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += String(chunk); });
  child.stderr.on("data", (chunk) => { logs += String(chunk); });
  const client = createSessionClient(() => base);

  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`生产服务提前退出：${child.exitCode}\n${logs}`);
      try {
        ready = (await fetch(base)).status === 200;
        if (ready) break;
      } catch {}
      await delay(100);
    }
    assert.ok(ready, "生产服务未在 10 秒内启动");

    await t.test("未登录请求可取得页面和公开 bootstrap", async () => {
      const page = await fetch(base);
      assert.equal(page.status, 200);
      assert.equal(await page.text(), builtHtml);
      const bootstrap = await fetch(`${base}/api/bootstrap`);
      assert.equal(bootstrap.status, 200);
      const data = await bootstrap.json();
      assert.equal(data.identity.kind, "visitor");
      assert.equal(data.csrf, null);
      assert.equal("token" in data, false);
    });

    await t.test("构建资源支持 GET、HEAD 和版本缓存", async () => {
      const assets = [...builtHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
      assert.ok(assets.length >= 2, "构建 HTML 应包含 JS 和 CSS");
      for (const asset of assets) {
        const response = await fetch(`${base}${asset}`);
        assert.equal(response.status, 200, asset);
        assert.match(response.headers.get("cache-control"), /immutable/);
        const size = (await response.arrayBuffer()).byteLength;
        assert.ok(size > 0);
        const head = await fetch(`${base}${asset}`, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(Number(head.headers.get("content-length")), size);
        assert.equal((await head.arrayBuffer()).byteLength, 0);
      }
    });

    await t.test("访客 Session 提供 CSRF，并可访问业务 API", async () => {
      const session = await client.guest();
      assert.equal(session.status, 201);
      assert.equal(session.data.identity.kind, "guest");
      assert.ok(client.cookie);
      assert.ok(client.csrf);
      const capabilities = await client.request("/api/v1/studio/capabilities");
      assert.equal(capabilities.status, 200);
      assert.equal(capabilities.data.mfa.local, true);
      const jobs = await client.request("/api/jobs");
      assert.equal(jobs.status, 200);
      assert.ok(Array.isArray(jobs.data.jobs));
      const denied = await client.request("/api/jobs", {}, { omitCsrf: true });
      assert.equal(denied.status, 403);
    });

    await t.test("管理员 Session 可访问管理接口，未登录不可访问", async () => {
      const missing = await fetch(`${base}/api/admin/settings`);
      assert.equal(missing.status, 403);
      const adminClient = createSessionClient(() => base);
      const login = await adminClient.login();
      assert.equal(login.status, 200);
      const settings = await adminClient.request("/api/admin/settings");
      assert.equal(settings.status, 200);
      assert.equal(typeof settings.data.policies.authorization, "string");
      assert.equal(typeof settings.data.integrations, "object");
      assert.equal(settings.data.integrations.proxyUrl.configured, false);
    });

    await t.test("SPA 回退工作，缺失静态资源和源码返回 404", async () => {
      const spa = await fetch(`${base}/workspace/relogin`);
      assert.equal(spa.status, 200);
      assert.equal(await spa.text(), builtHtml);
      for (const pathname of ["/assets/missing.js", "/src/main.jsx"]) {
        const response = await fetch(`${base}${pathname}`);
        assert.equal(response.status, 404, pathname);
      }
    });
  } finally {
    if (child.connected) child.send({ type: "test-shutdown" });
    const shutdown = await Promise.race([exited.then(() => true), delay(3000).then(() => false)]);
    if (!shutdown) {
      child.kill("SIGKILL");
      await exited;
    }
    const resolvedOutput = path.resolve(outputRoot);
    assert.ok(resolvedOutput.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
    await fs.rm(resolvedOutput, { recursive: true, force: true });
    await databaseFixture.close();
  }
  assert.doesNotMatch(logs, /VITE v|vite:hmr/, "生产服务不应启动 Vite 开发服务");
});

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
