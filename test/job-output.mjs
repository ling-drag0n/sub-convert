import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRunOutputPath, publishRunOutput, validateSub2ApiOutput } from "../src/job-output.mjs";

const email = "publish@example.test";
const accountId = "acct-publish";
const token = (claims) => `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const document = (accessToken) => ({
  type: "sub2api-data",
  version: 1,
  accounts: [{
    credentials: {
      email,
      access_token: accessToken,
      refresh_token: "RT",
      id_token: token({ email, "https://api.openai.com/auth": { account_id: accountId } }),
      chatgpt_account_id: accountId,
    },
    extra: { email },
  }],
});

test("单任务输出拒绝混入其他账号或重复账号，即使其中一项完全匹配", () => {
  const valid = document("current");
  const account = valid.accounts[0];
  const other = { credentials: { email: "unrelated@example.test" } };
  for (const accounts of [[account, other], [other, account], [account, account]]) {
    assert.throws(() => validateSub2ApiOutput({ ...valid, accounts }, email), {
      code: "JOB_OUTPUT_ACCOUNT_MISMATCH",
    });
  }
});

test("指定了已发布空间时，精简读取也必须核实账号身份", () => {
  const options = { requireComplete: false, accountId };
  const missing = { type: "sub2api-data", accounts: [{ credentials: { email } }] };
  assert.throws(() => validateSub2ApiOutput(missing, email, options), { code: "incomplete_credentials" });
  missing.accounts[0].credentials.access_token = "no-workspace";
  assert.throws(() => validateSub2ApiOutput(missing, email, options), { code: "account_mismatch" });
  assert.throws(() => validateSub2ApiOutput(document("other"), email, {
    ...options, accountId: "other-workspace",
  }), { code: "account_mismatch" });
  assert.equal(validateSub2ApiOutput(document("current"), email, options).credentials.account_id, accountId);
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
    const other = document("other");
    other.accounts[0].credentials.email = "other@example.test";
    const sidMiswritten = document("sid");
    sidMiswritten.accounts[0].credentials.chatgpt_account_id = "sid-session";
    const workspaceMiswritten = document("workspace");
    workspaceMiswritten.accounts[0].extra.workspace_id = "another-workspace";
    for (const raw of [
      '{"accounts":[',
      JSON.stringify(other),
      JSON.stringify(sidMiswritten),
      JSON.stringify(workspaceMiswritten),
    ]) {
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

test("显式空间与完整结果账号不符时，不发布且保留旧结果", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-workspace-publish-"));
  try {
    const outputPath = path.join(root, "output.json");
    const tempPath = createRunOutputPath(outputPath, "workspace-run");
    const old = JSON.stringify(document("old"));
    await fs.writeFile(outputPath, old);
    await fs.writeFile(tempPath, JSON.stringify(document("new")));
    await assert.rejects(publishRunOutput({
      tempPath,
      outputPath,
      runId: "00000000-0000-4000-8000-000000000004",
      expectedEmail: email,
      expectedAccountId: "another-workspace",
      isCurrent: () => true,
    }), { code: "account_mismatch" });
    assert.equal(await fs.readFile(outputPath, "utf8"), old);
    assert.deepEqual((await fs.readdir(root)).sort(), [path.basename(tempPath), "output.json"].sort());
    const published = await publishRunOutput({
      tempPath,
      outputPath,
      runId: "00000000-0000-4000-8000-000000000004",
      expectedEmail: email,
      expectedAccountId: accountId,
      isCurrent: () => true,
    });
    assert.equal(published.credentials.account_id, accountId);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
