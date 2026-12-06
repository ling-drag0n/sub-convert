import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createProtocolRunner } from "../src/console/infrastructure/protocol-runner.mjs";

test("Unix runner 启动独立进程组", () => {
  const calls = [];
  const runner = createProtocolRunner({
    platform: "linux",
    executable: "node",
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return { pid: 1234 };
    },
  });

  const child = runner.start("fixture.mjs", ["--one"], {
    cwd: "fixture-root",
    env: { FIXTURE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  assert.equal(child.pid, 1234);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "node");
  assert.deepEqual(calls[0].args, ["fixture.mjs", "--one"]);
  assert.deepEqual(calls[0].options.cwd, "fixture-root");
  assert.deepEqual(calls[0].options.env, { FIXTURE: "1" });
  assert.deepEqual(calls[0].options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(calls[0].options.detached, true);
});

test("Unix runner 终止时结束整个进程组", () => {
  const killCalls = [];
  const runner = createProtocolRunner({
    platform: "linux",
    spawnImpl: () => ({ pid: 4321 }),
    killImpl(pid, signal) {
      killCalls.push({ pid, signal });
    },
  });

  runner.terminate({ pid: 4321 }, "SIGTERM");

  assert.deepEqual(killCalls, [
    { pid: -4321, signal: "SIGTERM" },
  ]);
});

test("Windows runner 使用 taskkill 递归终止进程树", async () => {
  const calls = [];
  const runner = createProtocolRunner({
    platform: "win32",
    spawnImpl: () => ({ pid: 8765 }),
    terminateSpawnImpl(command, args, options) {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    },
  });

  await runner.terminate({ pid: 8765 }, "SIGTERM");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "taskkill");
  assert.deepEqual(calls[0].args, ["/PID", "8765", "/T", "/F"]);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.stdio, "ignore");
});

test("Windows runner 传播 taskkill 失败", async () => {
  const runner = createProtocolRunner({
    platform: "win32",
    terminateSpawnImpl() {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 1, null));
      return child;
    },
  });

  await assert.rejects(
    runner.terminate({ pid: 8766 }, "SIGTERM"),
    (error) => error.code === "ERR_PROTOCOL_TERMINATE_FAILED",
  );
});

test("runner 使用显式注入的终止实现", () => {
  const calls = [];
  const child = {};
  const runner = createProtocolRunner({
    terminateImpl(target, signal) {
      calls.push({ target, signal });
    },
  });

  runner.terminate(child, "SIGTERM");

  assert.deepEqual(calls, [{ target: child, signal: "SIGTERM" }]);
});

test("实际嵌套 Node 进程在 runner 终止后一起退出", { timeout: 15_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-protocol-runner-"));
  const parentScript = path.join(root, "parent.mjs");
  const childPidFile = path.join(root, "child.pid");
  await fs.writeFile(parentScript, `
    import { spawn } from "node:child_process";
    import fs from "node:fs/promises";
    const pidFile = process.argv[2];
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    await fs.writeFile(pidFile, String(child.pid), "utf8");
    setInterval(() => {}, 1000);
  `, "utf8");

  const runner = createProtocolRunner();
  let child = null;
  let nestedPid = null;
  try {
    child = runner.start(parentScript, [childPidFile], {
      cwd: root,
      stdio: ["ignore", "ignore", "ignore"],
    });
    nestedPid = Number(await waitForFile(childPidFile));
    assert.ok(Number.isInteger(nestedPid) && nestedPid > 0);
    assert.equal(isProcessAlive(child.pid), true);
    assert.equal(isProcessAlive(nestedPid), true);

    runner.terminate(child, "SIGTERM");
    await waitForExit(child);
    await waitForProcessExit(nestedPid);

    assert.equal(isProcessAlive(child.pid), false);
    assert.equal(isProcessAlive(nestedPid), false);
  } finally {
    if (child?.exitCode === null) {
      try {
        runner.terminate(child, "SIGKILL");
      } catch {}
      await waitForExit(child).catch(() => {});
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function waitForFile(filePath) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      return await fs.readFile(filePath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(25);
    }
  }
  throw new Error(`file was not created: ${filePath}`);
}

async function waitForProcessExit(pid) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await delay(25);
  }
  throw new Error(`process ${pid} is still alive`);
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("process did not exit")), 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
