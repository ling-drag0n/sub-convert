import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  listUnixProcessGroupPids,
  parsePsProcessTable,
  terminateProcessTree,
  terminateWindowsProcessTree,
} from "../src/process-tree.mjs";

test("BSD/macOS ps 进程表解析不依赖命令名或固定空格数", () => {
  assert.deepEqual(parsePsProcessTable(" 100 1 100 S+\n101   100 100 Z\ninvalid\n"), [
    { pid: 100, parentPid: 1, processGroupId: 100, state: "S" },
    { pid: 101, parentPid: 100, processGroupId: 100, state: "Z" },
  ]);
});

test("进程组扫描忽略 zombie", () => {
  const stats = new Map([
    [100, procStat(100, "Z", 1, 700)],
    [101, procStat(101, "S", 1, 700)],
  ]);

  assert.deepEqual(
    listUnixProcessGroupPids(700, procOptions(stats)),
    [101],
  );
});

test("进程表不可用时显式失败", () => {
  assert.throws(
    () => listUnixProcessGroupPids(700, {
      procRoot: "/missing-proc",
      readdirSync() {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
    }),
    (error) => error.code === "ERR_PROCESS_TABLE_UNAVAILABLE",
  );
});

test("SIGTERM 超时后升级 SIGKILL", async () => {
  const stats = new Map([[100, procStat(100, "S", 1, 100)]]);
  const killCalls = [];
  await terminateProcessTree(100, {
    platform: "linux",
    processGroup: true,
    timeoutMs: 0,
    ...procOptions(stats),
    killImpl(pid, signal) {
      killCalls.push({ pid, signal });
      if (signal === "SIGKILL") stats.delete(100);
    },
    delay: async () => {},
  });

  assert.deepEqual(killCalls, [
    { pid: -100, signal: "SIGTERM" },
    { pid: -100, signal: "SIGKILL" },
  ]);
});

test("root 已退出时仍等待并终止 descendant", async () => {
  const stats = new Map([
    [200, procStat(200, "S", 1, 200)],
    [201, procStat(201, "S", 200, 201)],
  ]);
  const killCalls = [];
  await terminateProcessTree(200, {
    platform: "linux",
    timeoutMs: 0,
    ...procOptions(stats),
    killImpl(pid, signal) {
      killCalls.push({ pid, signal });
      if (pid === 200 && signal === "SIGTERM") stats.delete(200);
      if (pid === 201 && signal === "SIGKILL") stats.delete(201);
      if (pid === 200 && signal === "SIGKILL") {
        const error = Object.assign(new Error("gone"), { code: "ESRCH" });
        throw error;
      }
    },
    delay: async () => {},
  });

  assert.deepEqual(killCalls, [
    { pid: 201, signal: "SIGTERM" },
    { pid: 200, signal: "SIGTERM" },
    { pid: 201, signal: "SIGKILL" },
    { pid: 200, signal: "SIGKILL" },
  ]);
});

test("knownDescendantPids 覆盖 root 已重父化的后代", async () => {
  const stats = new Map([[211, procStat(211, "S", 1, 211)]]);
  const killCalls = [];
  await terminateProcessTree(210, {
    platform: "linux",
    timeoutMs: 0,
    knownDescendantPids: [211],
    ...procOptions(stats),
    killImpl(pid, signal) {
      killCalls.push({ pid, signal });
      if (pid === 211 && signal === "SIGKILL") stats.delete(211);
    },
    delay: async () => {},
  });

  assert.deepEqual(killCalls, [
    { pid: 211, signal: "SIGTERM" },
    { pid: 210, signal: "SIGTERM" },
    { pid: 211, signal: "SIGKILL" },
    { pid: 210, signal: "SIGKILL" },
  ]);
});

test("processGroup=false 不发送负 PID", async () => {
  const stats = new Map([
    [300, procStat(300, "S", 1, 300)],
    [301, procStat(301, "S", 300, 301)],
  ]);
  const killCalls = [];
  await terminateProcessTree(300, {
    platform: "linux",
    timeoutMs: 10,
    ...procOptions(stats),
    killImpl(pid, signal) {
      killCalls.push({ pid, signal });
      if (signal === "SIGTERM") stats.delete(Math.abs(pid));
    },
    delay: async () => {},
  });

  assert.ok(killCalls.every(({ pid }) => pid > 0));
});

test("Windows taskkill 失败不会因 root 已退出而伪成功", async () => {
  const terminator = new EventEmitter();
  const child = { pid: 400, exitCode: 0 };
  const promise = terminateWindowsProcessTree(child, () => {
    queueMicrotask(() => terminator.emit("close", 1, null));
    return terminator;
  });

  await assert.rejects(
    promise,
    (error) => error.code === "ERR_PROCESS_TREE_TERMINATE_FAILED",
  );
});

test("Windows root 正常退出时跳过无效 taskkill，并标记后代未验证", async () => {
  const result = await terminateProcessTree(
    { pid: 401, exitCode: 0, signalCode: null },
    {
      platform: "win32",
      spawnImpl() {
        throw new Error("taskkill should not start after root exit");
      },
    },
  );

  assert.deepEqual(result, {
    status: "root-exited",
    rootExitCode: 0,
    rootSignal: null,
    descendantsVerified: false,
    cleanupVerified: false,
    diagnostic: "root exited before Windows taskkill; descendant cleanup is unverified",
  });
});

test("Windows taskkill 与 root 退出竞态返回未验证诊断", async () => {
  const terminator = new EventEmitter();
  const child = { pid: 403, exitCode: null, signalCode: null };
  const promise = terminateWindowsProcessTree(child, () => {
    queueMicrotask(() => {
      child.exitCode = 0;
      terminator.emit("close", 128, null);
    });
    return terminator;
  });
  const result = await promise;
  assert.equal(result.status, "root-exited");
  assert.equal(result.cleanupVerified, false);
  assert.equal(result.descendantsVerified, false);
});

test("Windows 异常退出保留未验证诊断而不伪称整树已清理", async () => {
  const result = await terminateProcessTree(
    { pid: 402, exitCode: null, signalCode: "SIGABRT" },
    {
      platform: "win32",
      spawnImpl() {
        throw new Error("taskkill should not start after root exit");
      },
    },
  );

  assert.equal(result.status, "root-exited");
  assert.equal(result.rootSignal, "SIGABRT");
  assert.equal(result.descendantsVerified, false);
  assert.equal(result.cleanupVerified, false);
  assert.match(result.diagnostic, /unverified/);
});

function procOptions(stats) {
  return {
    procRoot: "/fake-proc",
    readdirSync() {
      return [...stats.keys()].map((pid) => ({
        name: String(pid),
        isDirectory: () => true,
      }));
    },
    readFileSync(filePath) {
      const match = String(filePath).match(/(\d+)[\\/]stat$/);
      const stat = stats.get(Number(match?.[1]));
      if (!stat) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return stat;
    },
  };
}

function procStat(pid, state, parentPid, processGroupId) {
  return `${pid} (fixture) ${state} ${parentPid} ${processGroupId} 1 0 0 0`;
}
