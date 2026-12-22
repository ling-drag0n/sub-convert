import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entryPath = path.join(root, "web", "src", "studio", "workspace-controller.mjs");
const mainPath = path.join(root, "web", "src", "main.jsx");

test("workspace entry remains a composition root", async () => {
  const source = await fs.readFile(entryPath, "utf8");
  const lines = source.trimEnd().split(/\r?\n/);

  assert.ok(lines.length <= 250, `入口超过 250 行：${lines.length}`);
  assert.match(source, /createAccountsStore/);
  assert.match(source, /createWorkspaceLifecycle/);
  assert.match(source, /createWorkspaceOperations/);
  assert.match(source, /createNotifier/);
  assert.match(source, /createWorkspaceDownloads/);
  assert.match(source, /createConvertController/);
  assert.match(source, /createSplitController/);
  assert.match(source, /createEmailTokenController/);
  assert.match(source, /createMfaController/);
  assert.match(source, /createReloginController/);
  assert.doesNotMatch(source, /createWorkspaceState/);
  assert.doesNotMatch(source, /document\.querySelectorAll/);
  assert.doesNotMatch(source, /refreshCredential|startRelogin|lookupMfaCodes/);
});

test("workspace entry is reachable from the real web entry", async () => {
  const source = await fs.readFile(mainPath, "utf8");
  assert.match(source, /import\s+\{\s*mountWorkspace\s*\}\s+from\s+["'][^"']*workspace-controller\.mjs["']/);
  assert.match(source, /mountWorkspace\(document\.querySelector\("#app"\),\s*\{\s*mountProxyInput:\s*mountReloginProxy\s*\}\)/);
});
