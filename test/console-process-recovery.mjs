import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createDatabaseFixture, writeMasterKeyFile } from "./helpers/database-fixture.mjs";

const root = path.resolve(import.meta.dirname, "..");

test("真实 CLI 丢失 PostgreSQL 锁后退出，重启恢复并可正常释放锁", {
  timeout: 60_000,
  skip: !process.env.SUB_CONVERT_TEST_DATABASE_URL,
}, async (t) => {
  const fixture = await createDatabaseFixture(null, {
    driver: "postgres",
    startDatabase: false,
    masterKey: crypto.randomBytes(32),
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-console-process-"));
  const keyFile = await writeMasterKeyFile(directory, fixture.masterKey);
  const applicationName = `console_${fixture.schema}`;
  const databaseUrl = new URL(fixture.connectionString);
  databaseUrl.searchParams.set("application_name", applicationName);
  const environment = {
    ...process.env,
    NODE_ENV: "production",
    DATABASE_DRIVER: "postgres",
    DATABASE_URL: databaseUrl.toString(),
    SUB_CONVERT_MASTER_KEY_FILE: keyFile,
    ONBOARDING_OUTPUT_ROOT: path.join(directory, "jobs"),
    SUB2API_MONITOR_INTERVAL_MS: "3600000",
    PGAPPNAME: applicationName,
  };
  const children = new Set();

  t.after(async () => {
    try {
      for (const child of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        child.kill("SIGTERM");
        await waitForExit(child, 5_000).catch(async () => {
          child.kill("SIGKILL");
          await waitForExit(child, 5_000);
        });
      }
    } finally {
      await fixture.close();
      const relative = path.relative(os.tmpdir(), directory);
      assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  const first = startConsole(environment);
  children.add(first.child);
  const firstUrl = await first.ready;
  assert.equal((await fetch(`${firstUrl}/api/health/ready`)).status, 200);

  const firstLock = await waitForLock(fixture.base, applicationName);
  const terminated = await fixture.base.query(
    "SELECT pg_terminate_backend($1) AS terminated",
    [firstLock.pid],
  );
  assert.equal(terminated.rows[0]?.terminated, true, "必须实际终止 CLI 的 advisory-lock 连接");

  const firstExit = await waitForExit(first.child, 15_000);
  assert.equal(firstExit.code, 1, "数据库失效后 CLI 必须自行以非零状态退出");
  assert.equal(firstExit.signal, null, "应由 CLI 完成清理并退出，而非外部信号终止");
  assert.match(first.output.stderr, /\[fatal\].*数据库连接失效/);
  children.delete(first.child);
  await waitForNoLock(fixture.base, applicationName);

  const second = startConsole(environment);
  children.add(second.child);
  const secondUrl = await second.ready;
  assert.equal((await fetch(`${secondUrl}/api/health/ready`)).status, 200);
  const secondLock = await waitForLock(fixture.base, applicationName);
  assert.ok(secondLock.pid > 0);

  second.child.kill("SIGTERM");
  const secondExit = await waitForExit(second.child, 15_000);
  assert.ok(
    secondExit.code === 0 || (process.platform === "win32" && secondExit.signal),
    `SIGTERM 应正常关闭，实际 code=${secondExit.code} signal=${secondExit.signal}`,
  );
  children.delete(second.child);
  await waitForNoLock(fixture.base, applicationName);
});

function startConsole(environment) {
  const child = spawn(
    process.execPath,
    ["src/console-server.mjs", "--production", "--host=127.0.0.1", "--port=0"],
    {
      cwd: root,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const output = { stdout: "", stderr: "" };
  const onOutput = (stream, chunk) => {
    output[stream] += chunk.toString();
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => onOutput("stdout", chunk));
  child.stderr.on("data", (chunk) => onOutput("stderr", chunk));

  const ready = new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      cleanup();
      reject(new Error(`CLI 启动超时\n${output.stdout}${output.stderr}`));
    }, 15_000);
    const check = () => {
      const match = `${output.stdout}\n${output.stderr}`.match(
        /\[ok\] Sub Convert workspace: http:\/\/127\.0\.0\.1:(\d+)/,
      );
      if (!match) return;
      cleanup();
      resolve(`http://127.0.0.1:${match[1]}`);
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`CLI 启动前退出 code=${code} signal=${signal}\n${output.stdout}${output.stderr}`));
    };
    const cleanup = () => {
      clearTimeout(deadline);
      child.stdout.off("data", check);
      child.stderr.off("data", check);
      child.off("exit", onExit);
    };
    child.stdout.on("data", check);
    child.stderr.on("data", check);
    child.once("exit", onExit);
    check();
  });
  return { child, ready, output };
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      reject(new Error(`等待 CLI 退出超时（${timeoutMs}ms）`));
    }, timeoutMs);
    const onExit = (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    };
    child.once("exit", onExit);
  });
}

async function waitForLock(pool, applicationName) {
  return waitFor(async () => {
    const result = await pool.query(
      `SELECT a.pid FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND l.granted AND a.application_name = $1`,
      [applicationName],
    );
    return result.rows[0] || null;
  }, "等待 CLI 获取 advisory lock 超时");
}

async function waitForNoLock(pool, applicationName) {
  await waitFor(async () => {
    const result = await pool.query(
      `SELECT 1 FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND l.granted AND a.application_name = $1`,
      [applicationName],
    );
    return result.rowCount === 0;
  }, "等待 CLI 释放 advisory lock 超时");
}

async function waitFor(check, message, timeoutMs = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(message);
}
