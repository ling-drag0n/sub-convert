import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  clearPythonRuntimeCache,
  resolvePythonCommand,
} from "../src/python-runtime.mjs";

test.beforeEach(() => clearPythonRuntimeCache());

test("显式解释器失败时不回退到其他候选", async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = fakeChild();
    queueMicrotask(() => child.emit("error", Object.assign(new Error("not found"), { code: "ENOENT" })));
    return child;
  };

  await assert.rejects(
    resolvePythonCommand({
      configured: "configured-python",
      platform: "win32",
      spawnImpl,
      timeoutMs: 50,
    }),
    (error) => error.code === "PYTHON_RUNTIME_UNAVAILABLE"
      && error.diagnostics.candidate === "configured-python",
  );
  assert.equal(calls.length, 1);
});

test("自动候选按平台顺序探测并返回成功解释器", async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = fakeChild();
    queueMicrotask(() => {
      if (command === "python") child.emit("close", 0, null);
      else child.emit("close", 1, null);
    });
    return child;
  };

  const result = await resolvePythonCommand({
    platform: "win32",
    spawnImpl,
    cacheTtlMs: 0,
  });
  assert.deepEqual(result, { command: "python", args: [] });
  assert.deepEqual(calls.map((item) => item.command), ["python"]);
  assert.deepEqual(calls[0].args, ["-c", "import curl_cffi"]);
});

test("ENOENT 与导入失败使用 PYTHON_RUNTIME_UNAVAILABLE", async () => {
  const spawnImpl = (command) => {
    const child = fakeChild();
    queueMicrotask(() => {
      if (command === "python3") {
        child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));
      } else {
        child.stderr.emit("data", "ModuleNotFoundError: No module named curl_cffi");
        child.emit("close", 1, null);
      }
    });
    return child;
  };

  await assert.rejects(
    resolvePythonCommand({ platform: "linux", spawnImpl, timeoutMs: 50 }),
    (error) => error.code === "PYTHON_RUNTIME_UNAVAILABLE"
      && error.diagnostics.candidates.length === 2,
  );
});

test("进程资源错误与异常信号使用 PYTHON_RESOURCE_UNAVAILABLE", async () => {
  for (const resourceCode of ["EAGAIN", "EWOULDBLOCK", "ENOMEM", "EMFILE", "ENFILE"]) {
    const errorSpawn = () => {
      const child = fakeChild();
      queueMicrotask(() => child.emit("error", Object.assign(new Error(resourceCode), { code: resourceCode })));
      return child;
    };
    await assert.rejects(
      resolvePythonCommand({ configured: "python", spawnImpl: errorSpawn, timeoutMs: 50 }),
      (error) => error.code === "PYTHON_RESOURCE_UNAVAILABLE"
        && error.diagnostics.errorCode === resourceCode,
    );
    clearPythonRuntimeCache();
  }

  const signalSpawn = () => {
    const child = fakeChild();
    queueMicrotask(() => child.emit("close", null, "SIGABRT"));
    return child;
  };
  await assert.rejects(
    resolvePythonCommand({ configured: "python", spawnImpl: signalSpawn, timeoutMs: 50 }),
    (error) => error.code === "PYTHON_RESOURCE_UNAVAILABLE"
      && error.diagnostics.signal === "SIGABRT",
  );
});

test("exit 后等待 close，保留退出前最后一段 stderr", async () => {
  const spawnImpl = () => {
    const child = fakeChild();
    queueMicrotask(() => {
      child.emit("exit", 1, null);
      child.stderr.emit("data", "ModuleNotFoundError: No module named curl_cffi");
      setImmediate(() => child.emit("close", 1, null));
    });
    return child;
  };

  await assert.rejects(
    resolvePythonCommand({ configured: "python", spawnImpl, timeoutMs: 50 }),
    (error) => error.code === "PYTHON_RUNTIME_UNAVAILABLE"
      && error.diagnostics.stderr.includes("ModuleNotFoundError"),
  );
});

test("清理后晚到 error 不产生未处理异常", async () => {
  const spawnImpl = () => {
    const child = fakeChild();
    queueMicrotask(() => {
      child.emit("close", 1, null);
      setImmediate(() => child.emit("error", new Error("late child error")));
    });
    return child;
  };

  await assert.rejects(
    resolvePythonCommand({ configured: "python", spawnImpl, timeoutMs: 50 }),
    { code: "PYTHON_RUNTIME_UNAVAILABLE" },
  );
  await new Promise((resolve) => setImmediate(resolve));
});

test("探测超时会终止子进程并返回稳定错误码", async () => {
  let killed = 0;
  const spawnImpl = () => {
    const child = fakeChild();
    child.kill = () => { killed += 1; };
    return child;
  };

  await assert.rejects(
    resolvePythonCommand({ configured: "python", spawnImpl, timeoutMs: 10 }),
    (error) => error.code === "PYTHON_RUNTIME_PROBE_TIMEOUT"
      && error.diagnostics.timeoutMs === 10 && error.diagnostics.cleanupVerified === false,
  );
  assert.equal(killed, 1);
});

test("探测超时等待 kill 后的 close 确认，再报告已确认清理", async () => {
  let closed = false;
  const spawnImpl = () => {
    const child = fakeChild();
    child.kill = () => {
      setTimeout(() => { closed = true; child.emit("close", null, "SIGKILL"); }, 20);
      return true;
    };
    return child;
  };
  await assert.rejects(
    resolvePythonCommand({ configured: "python", spawnImpl, timeoutMs: 10 }),
    (error) => error.code === "PYTHON_RUNTIME_PROBE_TIMEOUT"
      && error.diagnostics.cleanupVerified === true,
  );
  assert.equal(closed, true);
});

test("成功结果缓存、并发 single-flight，失败不永久缓存", async () => {
  let calls = 0;
  let shouldFail = false;
  const spawnImpl = () => {
    calls += 1;
    const child = fakeChild();
    queueMicrotask(() => {
      if (shouldFail) child.emit("close", 1, null);
      else child.emit("close", 0, null);
    });
    return child;
  };

  const [first, second] = await Promise.all([
    resolvePythonCommand({ configured: "python", spawnImpl, timeoutMs: 50 }),
    resolvePythonCommand({ configured: "python", spawnImpl, timeoutMs: 50 }),
  ]);
  assert.deepEqual(first, second);
  first.args.push("mutated");
  assert.deepEqual(second, { command: "python", args: [] });
  assert.equal(calls, 1);

  clearPythonRuntimeCache();
  shouldFail = true;
  await assert.rejects(
    resolvePythonCommand({ configured: "python", spawnImpl, timeoutMs: 50 }),
    { code: "PYTHON_RUNTIME_UNAVAILABLE" },
  );
  shouldFail = false;
  await resolvePythonCommand({ configured: "python", spawnImpl, timeoutMs: 50 });
  assert.equal(calls, 3);
});

test("不同注入 spawn 实现互不共享缓存", async () => {
  let firstCalls = 0;
  let secondCalls = 0;
  const firstSpawn = () => {
    firstCalls += 1;
    const child = fakeChild();
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  };
  const secondSpawn = () => {
    secondCalls += 1;
    const child = fakeChild();
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  };

  await resolvePythonCommand({ configured: "python", spawnImpl: firstSpawn, timeoutMs: 50 });
  await resolvePythonCommand({ configured: "python", spawnImpl: secondSpawn, timeoutMs: 50 });
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 1);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  return child;
}
