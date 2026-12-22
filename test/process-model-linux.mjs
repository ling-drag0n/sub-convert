import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createProtocolRunner } from "../src/console/infrastructure/protocol-runner.mjs";
import { listUnixProcessGroupPids } from "../src/process-tree.mjs";

const linux = { skip: process.platform !== "linux", timeout: 15_000 };
const script = fileURLToPath(new URL("./helpers/process-model-protocol.mjs", import.meta.url));

test("真实进程模型：managed TLS、worker 后代共享 PGID，SIGABRT 后无活跃残留", linux, async (t) => {
  const { child, runner, result, exited } = startFixture(t, []);
  const info = await result;
  assert.equal(info.workerPgid, child.pid);
  assert.equal(info.runtimePgid, child.pid);
  const exit = await exited;
  assert.equal(exit.signal, "SIGABRT");
  await runner.waitForCleanup(child);
  assert.deepEqual(listUnixProcessGroupPids(child.pid), []);
});

test("真实进程模型：managed TLS.close 在根存活时回收 worker 及其后代", linux, async (t) => {
  const { child, runner, result, exited } = startFixture(t, ["--close-worker"]);
  const info = await result;
  assert.equal(info.workerPgid, child.pid);
  assert.equal(info.runtimePgid, child.pid);
  const exit = await exited;
  assert.equal(exit.code, 0);
  await runner.waitForCleanup(child);
  assert.deepEqual(listUnixProcessGroupPids(child.pid), []);
});

function startFixture(t, args) {
  const runner = createProtocolRunner();
  const child = runner.start(script, args, { cwd: fileURLToPath(new URL("..", import.meta.url)) });
  t.after(() => runner.terminate(child).catch(() => {}));
  let output = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-1_000); });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const result = new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const newline = output.indexOf("\n");
      if (newline >= 0) {
        try { resolve(JSON.parse(output.slice(0, newline))); }
        catch (error) { reject(error); }
      }
    });
    child.once("error", reject);
    child.once("close", () => { if (!output.includes("\n")) reject(new Error(`fixture ended without result: ${stderr}`)); });
  });
  // 同时挂接拒绝处理，避免另一项断言先失败时出现未处理拒绝。
  void result.catch(() => {});
  return { child, runner, result, exited };
}
