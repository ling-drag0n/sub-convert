import assert from "node:assert/strict";
import test from "node:test";
import { runtimeDiagnosticText, runtimeErrorText } from "../src/runtime-diagnostics.mjs";

test("运行时错误输出稳定错误码和脱敏单行消息", () => {
  const error = Object.assign(new Error(
    "fixture-password\n failed at https://user:pass@fixture.invalid/path?code=fixture-code token=fixture-token",
  ), { code: "PYTHON_RESOURCE_UNAVAILABLE" });
  const result = runtimeErrorText(error, { sensitiveValues: ["fixture-password"] });
  assert.match(result, /^PYTHON_RESOURCE_UNAVAILABLE: /);
  assert.doesNotMatch(result, /fixture-password|fixture-token|fixture-code|user:pass|[\r\n]/);
});

test("结构化诊断仅保留允许字段与文件名，不输出源码、locals 或任意堆栈", () => {
  const error = { diagnostics: {
    operation: "request", errno: 11, exceptionType: "BlockingIOError",
    retryable: false, arbitrarySecret: "fixture-secret",
    frames: Array.from({ length: 8 }, () => ({
      file: "D:\\private\\worker.py", line: 20, function: "handle",
      locals: { token: "fixture-token" }, source: "fixture-source",
    })),
    stderrTail: "password=fixture-password https://fixture.invalid/path?code=fixture-code",
  } };
  const result = runtimeDiagnosticText(error);
  const parsed = JSON.parse(result);
  assert.equal(parsed.frames.length, 5);
  assert.equal(parsed.frames[0].file, "worker.py");
  assert.equal(parsed.errno, 11);
  assert.equal(parsed.retryable, false);
  assert.doesNotMatch(result, /fixture-secret|fixture-token|fixture-password|fixture-source|fixture-code|private/);
});

test("诊断体积有上限，探测候选只保留两项", () => {
  const error = { diagnostics: {
    operation: "x".repeat(100_000), stderrTail: "x".repeat(100_000),
    candidates: Array.from({ length: 10 }, () => ({ candidate: "python", reason: "timeout", timeoutMs: 5000 })),
  } };
  const result = runtimeDiagnosticText(error);
  assert.ok(result.length <= 2_000);
  assert.equal(JSON.parse(result).candidates.length, 2);
  assert.equal(runtimeDiagnosticText(new Error("plain")), "");
});

test("最坏大小的诊断截减后仍为合法 JSON，候选 stderr 保持脱敏", () => {
  const source = Object.fromEntries(
    ["operation", "exceptionType", "systemCode", "signal", "reason", "candidate", "stderrTail", "stdout", "stderr"]
      .map((key) => [key, "x".repeat(1000)]),
  );
  source.frames = Array.from({ length: 5 }, () => ({ file: "x".repeat(100), function: "x".repeat(100), line: 10 }));
  source.candidates = [
    { candidate: "python", stderr: "password=fixture-secret", reason: "import_failed" },
    { candidate: "python3", stderr: "x".repeat(500), stdout: "x".repeat(500) },
  ];
  const result = runtimeDiagnosticText({ diagnostics: source });
  assert.ok(result.length <= 2000);
  assert.ok(JSON.parse(result));
  assert.doesNotMatch(result, /fixture-secret/);
  const probe = JSON.parse(runtimeDiagnosticText({
    diagnostics: { candidates: [{ candidate: "python", stderr: "password=fixture-secret", status: 1 }] },
  }));
  assert.match(probe.candidates[0].stderr, /redacted/);
});
