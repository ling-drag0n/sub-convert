import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";

import { readConsoleConfig } from "../src/console/config.mjs";

test("授权任务无进展看门狗默认 5 分钟", () => {
  const config = readConsoleConfig({}, {});
  assert.equal(config.jobIdleTimeoutMs, 300_000);
});

test("授权任务无进展看门狗支持 options 覆盖", () => {
  const config = readConsoleConfig({ jobIdleTimeoutMs: 180_000 }, {
    ONBOARDING_JOB_IDLE_TIMEOUT_MS: "420000",
  });
  assert.equal(config.jobIdleTimeoutMs, 180_000);
});

test("授权任务无进展看门狗读取环境变量", () => {
  const config = readConsoleConfig({}, { ONBOARDING_JOB_IDLE_TIMEOUT_MS: "420000" });
  assert.equal(config.jobIdleTimeoutMs, 420_000);
});

test("无效或非正看门狗配置回退到 5 分钟", () => {
  for (const value of ["0", "-1", "NaN", "Infinity", "not-a-number"]) {
    const config = readConsoleConfig({}, { ONBOARDING_JOB_IDLE_TIMEOUT_MS: value });
    assert.equal(config.jobIdleTimeoutMs, 300_000, value);
  }
});

test("Docker 部署模板透传同一空闲超时环境变量", async () => {
  for (const filename of ["compose.yaml", "compose.production.yaml", "compose.sqlite.yaml"]) {
    const contents = await fs.readFile(new URL(`../${filename}`, import.meta.url), "utf8");
    assert.match(contents, /ONBOARDING_JOB_IDLE_TIMEOUT_MS:\s*\$\{ONBOARDING_JOB_IDLE_TIMEOUT_MS:-300000\}/, filename);
  }
});
