import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readJson(relativePath) {
  return JSON.parse(await fs.readFile(path.join(root, relativePath), "utf8"));
}

test("完整验证先构建前端，再运行依赖生产构建的测试", async () => {
  const packageJson = await readJson("package.json");
  const verify = String(packageJson.scripts?.verify || "");
  const buildIndexes = allIndexes(verify, "npm run build");
  assert.equal(buildIndexes.length, 1, "verify 必须且只能包含一次 npm run build");
  assert.match(
    packageJson.scripts?.["check:ci"] || "",
    /^node --test --test-timeout=60000 test\/verification-pipeline\.mjs$/,
    "check:ci 必须执行本回归测试",
  );
  assert.ok(verify.includes("npm run check:ci"), "完整验证必须包含 CI 配置回归检查");

  const buildIndex = buildIndexes[0];
  const architectureIndex = verify.indexOf("npm run check:architecture");
  const firstTestIndex = verify.search(/npm run test:/);
  assert.notEqual(architectureIndex, -1, "verify 必须包含架构检查");
  assert.ok(buildIndex > architectureIndex, "build 应在架构检查之后");
  assert.ok(firstTestIndex > buildIndex, "build 必须在所有 npm run test:* 之前");

  for (const command of ["npm run check:studio", "npm run check:refactor", "npm run check &&"]) {
    const index = verify.indexOf(command);
    assert.notEqual(index, -1, `verify 缺少 ${command}`);
    assert.ok(buildIndex < index, `build 必须在 ${command} 之前`);
  }
});

test("Linux 和 Windows CI 都在验证前安装 Chromium", async () => {
  const workflow = await fs.readFile(path.join(root, ".github/workflows/check.yml"), "utf8");
  const windowsStart = workflow.indexOf("\n  windows:");
  assert.ok(windowsStart > 0, "CI 必须包含 Windows job");
  const linux = workflow.slice(0, windowsStart);
  const windows = workflow.slice(windowsStart);
  const installCommand = "npx playwright install --with-deps chromium";

  for (const [name, job] of [["Linux", linux], ["Windows", windows]]) {
    const npmCi = job.indexOf("run: npm ci");
    const install = job.indexOf(installCommand);
    const verify = job.indexOf(name === "Linux" ? "run: npm run verify" : "run: npm run test:sqlite");
    assert.ok(npmCi >= 0, `${name} job 缺少 npm ci`);
    assert.ok(install > npmCi, `${name} job 必须在 npm ci 后安装 Chromium`);
    assert.ok(verify > install, `${name} job 必须在安装 Chromium 后开始验证`);
  }
});

function allIndexes(text, needle) {
  const indexes = [];
  let offset = 0;
  while (true) {
    const index = text.indexOf(needle, offset);
    if (index < 0) return indexes;
    indexes.push(index);
    offset = index + needle.length;
  }
}
