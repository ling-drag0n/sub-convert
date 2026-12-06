import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRunOutputPath, publishRunOutput } from "../src/job-output.mjs";

const email = "publish@example.test";
const document = (accessToken) => ({
  type: "sub2api-data",
  version: 1,
  accounts: [{ credentials: { email, access_token: accessToken, refresh_token: "RT", id_token: "ID" } }],
});

test("当前 run 的完整输出发布到不可变版本文件，不覆盖旧凭据", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-publish-"));
  try {
    const outputPath = path.join(root, "output.json");
    const tempPath = createRunOutputPath(outputPath, "fixture-run");
    await fs.writeFile(outputPath, JSON.stringify(document("old")));
    await fs.writeFile(tempPath, JSON.stringify(document("new")));
    const published = await publishRunOutput({
      tempPath, outputPath, runId: "00000000-0000-4000-8000-000000000001",
      expectedEmail: email, isCurrent: () => true,
    });
    assert.equal(JSON.parse(await fs.readFile(outputPath, "utf8")).accounts[0].credentials.access_token, "old");
    assert.equal(
      JSON.parse(await fs.readFile(published.outputPath, "utf8")).accounts[0].credentials.access_token,
      "new",
    );
    await assert.rejects(fs.access(tempPath), { code: "ENOENT" });
    assert.deepEqual((await fs.readdir(root)).sort(), ["output.json", "output.published-00000000-0000-4000-8000-000000000001.json"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("截断或身份不符的临时输出不会改动上次有效凭据", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-publish-"));
  try {
    const outputPath = path.join(root, "output.json");
    const tempPath = createRunOutputPath(outputPath, "fixture-run");
    const old = JSON.stringify(document("old"));
    await fs.writeFile(outputPath, old);
    for (const raw of ['{"accounts":[', JSON.stringify({ ...document("other"), accounts: [{ credentials: { ...document("other").accounts[0].credentials, email: "other@example.test" } }] })]) {
      await fs.writeFile(tempPath, raw);
      await assert.rejects(publishRunOutput({
        tempPath, outputPath, runId: "00000000-0000-4000-8000-000000000002",
        expectedEmail: email, isCurrent: () => true,
      }));
      assert.equal(await fs.readFile(outputPath, "utf8"), old);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("运行代次在 rename 等待期间失效时不会留下发布文件", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-publish-"));
  const originalRename = fs.rename;
  let entered;
  let release;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const releasePromise = new Promise((resolve) => { release = resolve; });
  let current = true;
  try {
    const outputPath = path.join(root, "output.json");
    const tempPath = createRunOutputPath(outputPath, "fixture-run");
    await fs.writeFile(outputPath, JSON.stringify(document("old")));
    await fs.writeFile(tempPath, JSON.stringify(document("new")));
    fs.rename = async (...args) => {
      entered();
      await releasePromise;
      return originalRename(...args);
    };
    const publishing = publishRunOutput({
      tempPath, outputPath, runId: "00000000-0000-4000-8000-000000000003",
      expectedEmail: email, isCurrent: () => current,
    });
    await enteredPromise;
    current = false;
    release();
    assert.equal(await publishing, null);
    assert.equal(JSON.parse(await fs.readFile(outputPath, "utf8")).accounts[0].credentials.access_token, "old");
    await assert.rejects(fs.access(tempPath), { code: "ENOENT" });
    await assert.rejects(fs.access(path.join(root, "output.published-00000000-0000-4000-8000-000000000003.json")), { code: "ENOENT" });
  } finally {
    fs.rename = originalRename;
    release();
    await fs.rm(root, { recursive: true, force: true });
  }
});
