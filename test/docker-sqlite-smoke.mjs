import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const image = process.env.SUB_CONVERT_DOCKER_IMAGE;
if (!image) throw new Error("请设置 SUB_CONVERT_DOCKER_IMAGE，先构建再执行容器验收");
const binary = process.platform === "win32" ? "docker.exe" : "docker";
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-docker-sqlite-"));
const data = path.join(directory, "data");
const key = path.join(directory, "master-key");
const name = `sub-convert-sqlite-smoke-${crypto.randomBytes(5).toString("hex")}`;
await fs.mkdir(data);
await fs.writeFile(key, `${crypto.randomBytes(32).toString("base64url")}\n`, { mode: 0o600 });
const common = [
  "--network", "none", "--read-only", "--tmpfs", "/tmp:size=64m,mode=1777",
  "--mount", `type=bind,source=${data},target=/var/lib/sub-convert`,
  "--mount", `type=bind,source=${key},target=/run/secrets/sub_convert_master_key,readonly`,
  "-e", "DATABASE_DRIVER=sqlite",
  "-e", "SQLITE_PATH=/var/lib/sub-convert/app.sqlite",
  "-e", "SUB_CONVERT_MASTER_KEY_FILE=/run/secrets/sub_convert_master_key",
  "-e", "SUB_CONVERT_ORIGIN=http://127.0.0.1:4400",
  "-e", "ONBOARDING_OUTPUT_ROOT=/var/lib/sub-convert/jobs",
];

function docker(args, input) {
  const result = spawnSync(binary, args, {
    encoding: "utf8", input, timeout: 120_000, windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${args[0]} failed: ${result.error?.message || result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

let running = false;
function start() {
  docker(["run", "-d", "--rm", "--name", name, ...common, image]);
  running = true;
}
function stop() {
  docker(["stop", "--time", "15", name]);
  running = false;
}

const checks = String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
const assets = "/app/web/dist/assets";
const scripts = fs.readdirSync(assets).filter(name => name.endsWith(".js"))
  .map(name => fs.readFileSync(assets + "/" + name, "utf8"));
assert.equal(scripts.some(text => text.includes("Download the React DevTools")), false);
assert.equal(scripts.some(text => text.includes("Minified React error")), true);
const base = "http://127.0.0.1:4400";
for (let attempt = 0; ; attempt += 1) {
  try {
    assert.equal((await fetch(base + "/api/health/ready")).status, 200);
    break;
  } catch (error) {
    if (attempt >= 100) throw error;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
for (const route of ["/", "/admin", "/api/bootstrap"]) {
  assert.equal((await fetch(base + route)).status, 200);
}
assert.equal((await fetch(base + "/api/admin/settings")).status, 403);
const login = await fetch(base + "/api/admin/session", {
  method: "POST",
  headers: { "content-type": "application/json", origin: base },
  body: JSON.stringify({ username: "admin", password: "fixture-docker-password" }),
});
assert.equal(login.status, 200);
const cookie = login.headers.get("set-cookie").split(";")[0];
const session = await login.json();
const headers = {
  cookie, origin: base, "x-csrf-token": session.csrf, "content-type": "application/json",
};
assert.equal((await fetch(base + "/api/admin/settings", { headers })).status, 200);
const jobs = await fetch(base + "/api/jobs", { headers });
assert.equal(jobs.status, 200);
assert.equal((await jobs.json()).jobs.filter(job => job.email === "legacy-docker@example.test").length, 1);
const firstRun = process.env.SMOKE_CREATE === "1";
if (firstRun) {
  const created = await fetch(base + "/api/admin/keys", {
    method: "POST", headers,
    body: JSON.stringify({ name: "docker-persisted-fixture", modules: ["authorization"] }),
  });
  assert.equal(created.status, 201);
}
const response = await fetch(base + "/api/admin/keys", { headers });
assert.equal(response.status, 200);
const { keys } = await response.json();
assert.equal(keys.filter(key => key.name === "docker-persisted-fixture").length, 1);
assert.notEqual(process.getuid(), 0);
console.log(JSON.stringify({
  phase: firstRun ? "first-start" : "restart", passed: true,
  nodeVersion: process.version, sqliteVersion: process.versions.sqlite,
  uid: process.getuid(), database: "sqlite", persistedKeys: keys.length,
  network: "none", readOnlyRoot: true, productionFrontend: true,
}));
`;

try {
  console.log(docker(["run", "--rm", ...common, image, "node", "scripts/db-migrate.mjs"]));
  console.log(docker([
    "run", "--rm", "-i", ...common, image, "node", "scripts/admin-account.mjs",
    "init", "--username", "admin", "--password-stdin",
  ], "fixture-docker-password\n"));
  docker(["run", "--rm", ...common, image, "node", "--input-type=module", "-e", String.raw`
    import fs from "node:fs/promises";
    const source = "/var/lib/sub-convert/legacy-source/legacy-fixture";
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(source + "/job-meta.json", JSON.stringify({
      email: "legacy-docker@example.test", status: "completed",
    }));
    await fs.writeFile(source + "/sub2api-import-oauth.json", JSON.stringify({
      type: "sub2api-data", accounts: [{ credentials: {
        email: "legacy-docker@example.test", access_token: "fixture-access",
        refresh_token: "fixture-refresh", id_token: "fixture-id",
      } }],
    }));
  `]);
  const importArgs = [
    "run", "--rm", ...common, image, "node", "scripts/import-legacy.mjs",
    "--source", "/var/lib/sub-convert/legacy-source",
    "--target-output-root", "/var/lib/sub-convert/jobs", "--apply",
  ];
  assert.match(docker(importArgs), /imported=1 skipped=0/);
  assert.match(docker(importArgs), /imported=0 skipped=1/);
  console.log(JSON.stringify({ phase: "legacy-import", passed: true, idempotent: true }));
  start();
  console.log(docker(["exec", "-e", "SMOKE_CREATE=1", name, "node", "--input-type=module", "-e", checks]));
  const locked = spawnSync(binary, [
    "run", "--rm", ...common, image, "node", "scripts/db-migrate.mjs",
  ], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  assert.notEqual(locked.status, 0);
  assert.match(locked.stdout + locked.stderr, /ERR_DATABASE_INSTANCE_LOCK/);
  console.log(JSON.stringify({
    phase: "second-instance", passed: true, rejectedBy: "ERR_DATABASE_INSTANCE_LOCK",
  }));
  stop();
  start();
  console.log(docker(["exec", name, "node", "--input-type=module", "-e", checks]));
  console.log(JSON.stringify({
    status: "passed", image, exposedHostPorts: [], originalInstancesTouched: false,
  }));
} finally {
  if (running) stop();
  const relative = path.relative(os.tmpdir(), directory);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  await fs.rm(directory, { recursive: true, force: true });
}
