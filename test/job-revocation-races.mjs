import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import pg from "pg";

import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

const cases = [
  { label: "停用 Key", action: "disable" },
  { label: "撤销 Key", action: "revoke" },
  { label: "删除 Key", action: "key-delete" },
  { label: "轮换 Key", action: "rotate" },
  { label: "移除模块", action: "modules" },
  { label: "关闭模块", action: "policy" },
  { label: "Key 到期", action: "expiry" },
  { label: "用户取消", action: "cancel" },
  { label: "管理员批量取消", action: "cancel-all" },
  { label: "管理员删除", action: "delete" },
  { label: "元数据保存期间停用", action: "disable", stage: "metadata" },
];

for (const scenario of cases) {
  test(`真实应用：${scenario.label}阻断发布收尾的迟到完成`, {
    timeout: 15_000,
    skip: process.env.SUB_CONVERT_TEST_DRIVER === "sqlite" && scenario.stage === "metadata",
  }, async () => {
    await runPublicationRace(scenario);
  });
}

async function runPublicationRace({ action, stage = "read" }) {
  let run;
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    spawnImpl(_file, args) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      child.kill = () => true;
      run = { child, outputPath: args[args.indexOf("--sub2api-out") + 1] };
      return child;
    },
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
  });
  const readFile = fs.readFile;
  const query = pg.Pool.prototype.query;
  const entered = deferred();
  const release = deferred();
  let stopping;
  let jobId;
  let blocked = false;
  try {
    const admin = fixture.client();
    await admin.login();
    const key = (await admin.request("/api/admin/keys", {
      name: "结果发布竞态", modules: ["authorization"],
      ...(action === "expiry" ? { expiresAt: new Date(Date.now() + 1_500).toISOString() } : {}),
    })).data;
    const client = fixture.client();
    await client.key(key.secret);
    const created = await client.request("/api/jobs", { email: "publish-race@example.test" });
    assert.equal(created.status, 201);
    jobId = created.data.job.id;
    await waitFor(() => Boolean(run));
    await writeOutput(run.outputPath, "publish-race@example.test");
    fs.readFile = async function (filename, ...args) {
      if (stage === "read" && !blocked && filename === run.outputPath) {
        blocked = true;
        entered.resolve();
        await release.promise;
      }
      return readFile.call(this, filename, ...args);
    };
    pg.Pool.prototype.query = function (sql, values, ...rest) {
      const result = query.call(this, sql, values, ...rest);
      const text = typeof sql === "string" ? sql : sql?.text;
      const params = typeof sql === "string" ? values : sql?.values;
      if (stage === "metadata" && !blocked && text?.includes("UPDATE app_jobs SET")
        && params?.[0] === jobId && params[3] === "completed") {
        blocked = true;
        return Promise.resolve(result).then(async (data) => {
          entered.resolve();
          await release.promise;
          return data;
        });
      }
      return result;
    };
    run.child.emit("close", 0, null);
    await waitFor(() => blocked);
    await entered.promise;
    if (["disable", "modules"].includes(action)) {
      stopping = admin.request(`/api/admin/keys/${key.id}`,
        action === "disable" ? { enabled: false } : { modules: [] }, { method: "PATCH" });
    } else if (["revoke", "rotate"].includes(action)) {
      stopping = admin.request(`/api/admin/keys/${key.id}/${action}`, {});
    } else if (action === "key-delete") {
      stopping = admin.request(`/api/admin/keys/${key.id}`, undefined, { method: "DELETE" });
    } else if (action === "policy") {
      stopping = admin.request("/api/admin/settings", { policies: { authorization: "off" } }, { method: "PATCH" });
    } else if (action === "cancel") {
      stopping = client.request(`/api/jobs/${jobId}/cancel`, {});
    } else if (action === "cancel-all") {
      stopping = admin.request("/api/jobs/cancel-all", {});
    } else if (action === "delete") {
      stopping = admin.request("/api/jobs/delete-batch", { ids: [jobId] });
    }
    // 确认取消已在锁外失效运行身份，收尾此时仍被精确阻塞。
    await waitFor(async () => (await admin.request("/api/admin/jobs")).data.jobs
      .find((item) => item.id === jobId)?.status === "canceling");
    release.resolve();
    if (stopping) assert.equal((await stopping).status, 200);
    const jobs = await admin.request("/api/admin/jobs");
    let job = jobs.data.jobs.find((item) => item.id === jobId);
    if (action === "delete") {
      assert.equal(job, undefined);
      assert.equal((await fixture.pool.query("SELECT id FROM app_jobs WHERE id=$1", [jobId])).rowCount, 0);
    } else {
      await waitFor(async () => (await fixture.pool.query(
        "SELECT status FROM app_jobs WHERE id=$1", [jobId],
      )).rows[0]?.status === "canceled");
      job = (await admin.request("/api/admin/jobs")).data.jobs.find((item) => item.id === jobId);
      assert.equal(job.status, "canceled");
      assert.equal(job.canDownload, false);
    }
    if (stage === "read" || action === "delete") {
      await assert.rejects(fs.stat(run.outputPath.replace(/\.run-[^.]+\.tmp$/, "")), { code: "ENOENT" });
    }
    if (["disable", "revoke", "key-delete", "rotate", "expiry"].includes(action)) {
      assert.equal((await client.request("/api/jobs")).status, 401);
    }
  } finally {
    release.resolve();
    fs.readFile = readFile;
    pg.Pool.prototype.query = query;
    await stopping?.catch(() => {});
    await fixture.close();
  }
}

for (const action of ["cancel", "disable", "delete"]) {
  test(`真实应用：已有完成结果的二次授权在 ${action} 期间不会覆盖旧版本`, {
    timeout: 15_000,
  }, async () => {
    await runCompletedPublicationRace(action);
  });
}

for (const committed of [false, true]) test(`真实应用：元数据${committed ? "已提交" : "提交前"}报错保留结果并重启恢复`, {
  timeout: 15_000,
  skip: process.env.SUB_CONVERT_TEST_DRIVER === "sqlite",
}, async () => {
  let run;
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    spawnImpl(_file, args) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      child.kill = () => true;
      run = { child, outputPath: args[args.indexOf("--sub2api-out") + 1] };
      return child;
    },
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
  });
  const originalQuery = pg.Pool.prototype.query;
  let metadataCommitObserved = false;
  try {
    const admin = fixture.client();
    await admin.login();
    const key = (await admin.request("/api/admin/keys", {
      name: "元数据提交后异常", modules: ["authorization"],
    })).data;
    const client = fixture.client();
    await client.key(key.secret);
    const created = await client.request("/api/jobs", { email: "post-commit@example.test" });
    assert.equal(created.status, 201);
    const jobId = created.data.job.id;
    await waitFor(() => Boolean(run));

    pg.Pool.prototype.query = function queryAfterCommit(sql, values, ...rest) {
      const text = typeof sql === "string" ? sql : sql?.text;
      const params = typeof sql === "string" ? values : sql?.values;
      if (!metadataCommitObserved
        && text?.includes("UPDATE app_jobs SET")
        && params?.[0] === jobId
        && params?.[3] === "completed") {
        metadataCommitObserved = true;
        const result = committed ? originalQuery.call(this, sql, values, ...rest) : Promise.resolve();
        return Promise.resolve(result).then(() => {
          pg.Pool.prototype.query = originalQuery;
          throw new Error("fixture client observed a post-commit connection error");
        });
      }
      return originalQuery.call(this, sql, values, ...rest);
    };

    await writeOutput(run.outputPath, "post-commit@example.test");
    run.child.emit("close", 0, null);
    await waitFor(() => metadataCommitObserved);
    await waitFor(async () => (await admin.request("/api/admin/jobs")).data.jobs
      .find((item) => item.id === jobId)?.status === "finalizing");

    await fixture.restart();
    await waitFor(async () => (await admin.request("/api/admin/jobs")).data.jobs
      .find((item) => item.id === jobId)?.status === "completed");

    const persisted = await fixture.pool.query(
      "SELECT scope, payload FROM app_jobs WHERE id=$1",
      [jobId],
    );
    assert.equal(persisted.rowCount, 1);
    const row = persisted.rows[0];
    const payload = createSecretBox(fixture.key).open(
      JSON.parse(row.payload),
      `job:${row.scope}:${jobId}`,
    );
    assert.match(payload.outputPath, /\.published-[0-9a-f-]{36}\.json$/i);
    assert.equal(await fs.stat(payload.outputPath).then(() => true), true);
    await assert.rejects(fs.stat(run.outputPath), { code: "ENOENT" });
  } finally {
    pg.Pool.prototype.query = originalQuery;
    await fixture.close();
  }
});

for (const committed of [false, true]) test(`真实应用：元数据${committed ? "已提交" : "提交前"}报错与用户取消并发时不接纳候选`, {
  timeout: 15_000,
  skip: process.env.SUB_CONVERT_TEST_DRIVER === "sqlite",
}, async () => {
  let run;
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    spawnImpl(_file, args) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      child.kill = () => true;
      run = { child, outputPath: args[args.indexOf("--sub2api-out") + 1] };
      return child;
    },
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
  });
  const originalQuery = pg.Pool.prototype.query;
  const entered = deferred();
  const release = deferred();
  let stopping;
  let candidatePath;
  try {
    const admin = fixture.client();
    await admin.login();
    const key = (await admin.request("/api/admin/keys", {
      name: "元数据报错取消竞态", modules: ["authorization"],
    })).data;
    const client = fixture.client();
    await client.key(key.secret);
    const created = await client.request("/api/jobs", {
      email: `metadata-cancel-${committed ? "post" : "pre"}@example.test`,
    });
    assert.equal(created.status, 201);
    const jobId = created.data.job.id;
    await waitFor(() => Boolean(run));

    pg.Pool.prototype.query = async function queryMetadataFailure(sql, values, ...rest) {
      const text = typeof sql === "string" ? sql : sql?.text;
      const params = typeof sql === "string" ? values : sql?.values;
      if (text?.includes("UPDATE app_jobs SET")
        && params?.[0] === jobId
        && params?.[3] === "completed") {
        if (committed) await originalQuery.call(this, sql, values, ...rest);
        entered.resolve();
        await release.promise;
        pg.Pool.prototype.query = originalQuery;
        throw new Error("fixture client observed a metadata connection error");
      }
      return originalQuery.call(this, sql, values, ...rest);
    };

    await writeOutput(run.outputPath, `metadata-cancel-${committed ? "post" : "pre"}@example.test`);
    run.child.emit("close", 0, null);
    await entered.promise;

    const baseOutputPath = run.outputPath.replace(/\.run-[^.]+\.tmp$/, "");
    const outputDirectory = path.dirname(baseOutputPath);
    const published = (await fs.readdir(outputDirectory))
      .find((filename) => /\.published-[0-9a-f-]{36}\.json$/i.test(filename));
    assert.ok(published, "发布阶段必须先创建 candidate");
    candidatePath = path.join(outputDirectory, published);
    assert.equal(await fs.stat(candidatePath).then(() => true), true);

    stopping = client.request(`/api/jobs/${jobId}/cancel`, {});
    await waitFor(async () => (await admin.request("/api/admin/jobs")).data.jobs
      .find((item) => item.id === jobId)?.status === "canceling");
    release.resolve();
    assert.equal((await stopping).status, 200);

    await waitFor(async () => (await fixture.pool.query(
      "SELECT status FROM app_jobs WHERE id=$1", [jobId],
    )).rows[0]?.status === "canceled");
    const jobs = (await admin.request("/api/admin/jobs")).data.jobs;
    const job = jobs.find((item) => item.id === jobId);
    assert.equal(job.status, "canceled");
    assert.equal(job.canDownload, false);

    const persisted = await fixture.pool.query(
      "SELECT scope, payload FROM app_jobs WHERE id=$1",
      [jobId],
    );
    assert.equal(persisted.rowCount, 1);
    const row = persisted.rows[0];
    const payload = createSecretBox(fixture.key).open(
      JSON.parse(row.payload),
      `job:${row.scope}:${jobId}`,
    );
    assert.equal(payload.status, "canceled");
    assert.equal(payload.resultSaved, false);
    assert.equal(payload.outputPath, baseOutputPath);
    await assert.rejects(fs.stat(candidatePath), { code: "ENOENT" });
  } finally {
    release.resolve();
    pg.Pool.prototype.query = originalQuery;
    await stopping?.catch(() => {});
    await fixture.close();
  }
});

async function runCompletedPublicationRace(action) {
  const runs = [];
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    spawnImpl(_file, args) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      child.kill = () => true;
      runs.push({
        child,
        outputPath: args[args.indexOf("--sub2api-out") + 1],
      });
      return child;
    },
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
  });
  const originalRename = fs.rename;
  const entered = deferred();
  const release = deferred();
  let stopping;
  let blocked = false;
  let candidatePath = "";
  try {
    const admin = fixture.client();
    await admin.login();
    const key = (await admin.request("/api/admin/keys", {
      name: "已有结果的发布竞态", modules: ["authorization"],
    })).data;
    const client = fixture.client();
    await client.key(key.secret);
    const created = await client.request("/api/jobs", { email: "completed-race@example.test" });
    assert.equal(created.status, 201);
    const jobId = created.data.job.id;

    await waitFor(() => runs.length === 1);
    await writeOutput(runs[0].outputPath, "completed-race@example.test");
    runs[0].child.emit("close", 0, null);
    await waitFor(async () => (await client.request("/api/jobs")).data.jobs
      .find((item) => item.id === jobId)?.status === "completed");

    const baseOutputPath = runs[0].outputPath.replace(/\.run-[^.]+\.tmp$/, "");
    const outputDirectory = path.dirname(baseOutputPath);
    const firstPublishedPath = path.join(
      outputDirectory,
      (await fs.readdir(outputDirectory))
        .find((filename) => /\.published-[0-9a-f-]{36}\.json$/i.test(filename)),
    );
    const firstPublishedContent = await fs.readFile(firstPublishedPath, "utf8");

    const relogin = await client.request(`/api/jobs/${jobId}/relogin`, {});
    assert.equal(relogin.status, 200, JSON.stringify(relogin.data));
    await waitFor(() => runs.length === 2);
    await delay(20);
    await writeOutput(runs[1].outputPath, "completed-race@example.test", "second-access");

    fs.rename = async function blockSecondPublication(source, destination, ...args) {
      if (!blocked && source === runs[1].outputPath
        && /\.published-[0-9a-f-]{36}\.json$/i.test(String(destination))) {
        blocked = true;
        candidatePath = String(destination);
        entered.resolve();
        await release.promise;
      }
      return originalRename.call(fs, source, destination, ...args);
    };
    runs[1].child.emit("close", 0, null);
    await entered.promise;

    if (action === "cancel") {
      stopping = client.request(`/api/jobs/${jobId}/cancel`, {});
    } else if (action === "disable") {
      stopping = admin.request(`/api/admin/keys/${key.id}`, { enabled: false }, { method: "PATCH" });
    } else {
      stopping = admin.request("/api/jobs/delete-batch", { ids: [jobId] });
    }
    await waitFor(async () => (await admin.request("/api/admin/jobs")).data.jobs
      .find((item) => item.id === jobId)?.status === "canceling");
    release.resolve();
    assert.equal((await stopping).status, 200);

    if (action === "delete") {
      assert.equal(
        (await fixture.pool.query("SELECT id FROM app_jobs WHERE id=$1", [jobId])).rowCount,
        0,
      );
      await assert.rejects(fs.stat(outputDirectory), { code: "ENOENT" });
      await assert.rejects(fs.stat(candidatePath), { code: "ENOENT" });
    } else {
      await waitFor(async () => (await fixture.pool.query(
        "SELECT status FROM app_jobs WHERE id=$1", [jobId],
      )).rows[0]?.status === "canceled");
      assert.equal(await fs.readFile(firstPublishedPath, "utf8"), firstPublishedContent);
      await assert.rejects(fs.stat(candidatePath), { code: "ENOENT" });
      if (action === "cancel") {
        const download = await client.request(`/api/jobs/${jobId}/download`);
        assert.equal(download.status, 200);
        assert.equal(download.data.accounts[0].credentials.access_token, "fixture-access");
      } else {
        assert.equal(await fs.stat(firstPublishedPath).then(() => true), true);
      }
    }
  } finally {
    release.resolve();
    fs.rename = originalRename;
    await stopping?.catch(() => {});
    await fixture.close();
  }
}

for (const mode of ["totp_setup", "password_add"]) {
  test(`真实应用：撤权保留上游已生效的 ${mode} 恢复材料`, { timeout: 15_000 }, async () => {
    const runs = [];
    const fixture = await createAdminFixture({
      authorizationProxy: true,
      spawnImpl(_file, args, options) {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { write() {} };
        child.kill = () => true;
        runs.push({ child, args, env: options.env });
        return child;
      },
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
    });
    const readFile = fs.readFile;
    const entered = deferred();
    const release = deferred();
    let stopping;
    try {
      const admin = fixture.client();
      await admin.login();
      const key = (await admin.request("/api/admin/keys", {
        name: "保留已生效凭据", modules: ["authorization", "account_setup"],
      })).data;
      const client = fixture.client();
      await client.key(key.secret);
      const email = `${mode}@example.test`;
      const created = await client.request("/api/jobs", { email });
      const id = created.data.job.id;
      await waitFor(() => runs.length === 1);
      const output = runs[0].args[runs[0].args.indexOf("--sub2api-out") + 1];
      await writeOutput(output, email);
      runs[0].child.emit("close", 0, null);
      await waitFor(async () => (await client.request("/api/jobs")).data.jobs[0]?.status === "completed");
      const endpoint = mode === "totp_setup" ? "setup-2fa" : "add-password";
      assert.equal((await client.request(`/api/jobs/${id}/${endpoint}`, {})).status, 200);
      await waitFor(() => runs.length === 2);
      const run = runs[1];
      const resultFlag = mode === "totp_setup" ? "--totp-result" : "--password-add-result";
      const resultPath = run.args[run.args.indexOf(resultFlag) + 1];
      const material = mode === "totp_setup"
        ? { secret: "NB2W45DFOIZAQWER", otpauth_uri: "otpauth://totp/fixture", activation_succeeded: true }
        : { password: run.env.CHATGPT_NEW_PASSWORD, added_at: new Date().toISOString() };
      await fs.writeFile(resultPath, JSON.stringify({
        version: 1, email, scope: run.env.SUB_CONVERT_JOB_SCOPE,
        operation_id: run.env.SUB_CONVERT_OPERATION_ID, ...material,
      }));
      let blocked = false;
      fs.readFile = async function (filename, ...args) {
        if (!blocked && filename === resultPath) {
          blocked = true;
          entered.resolve();
          await release.promise;
        }
        return readFile.call(this, filename, ...args);
      };
      run.child.emit("close", 0, null);
      await entered.promise;
      stopping = admin.request(`/api/admin/keys/${key.id}`, { enabled: false }, { method: "PATCH" });
      await waitFor(async () => (await admin.request("/api/admin/jobs")).data.jobs
        .find((item) => item.id === id)?.status === "canceling");
      release.resolve();
      assert.equal((await stopping).status, 200);
      const response = await admin.request(`/api/jobs/${id}/account-setup-result`);
      assert.equal(response.status, 200);
      const field = mode === "totp_setup" ? "totpSecret" : "password";
      const expected = mode === "totp_setup" ? material.secret : material.password;
      assert.equal(response.data[field], expected);
      const row = (await fixture.pool.query("SELECT sealed FROM app_credentials WHERE scope=$1 AND email=$2",
        [`key:${key.id}`, email])).rows[0];
      const credentials = createSecretBox(fixture.key).open(
        JSON.parse(row.sealed), `credential:key:${key.id}:${email}`,
      );
      assert.equal(credentials[field], expected);
      await assert.rejects(fs.stat(resultPath), { code: "ENOENT" });
      assert.equal(runs.length, 2, "撤权收尾只保存既有结果，不启动新的协议进程");
    } finally {
      release.resolve();
      fs.readFile = readFile;
      await stopping?.catch(() => {});
      await fixture.close();
    }
  });
}

async function writeOutput(filename, email, accessToken = "fixture-access") {
  await fs.writeFile(filename, JSON.stringify({
    type: "sub2api-data",
    accounts: [{
      name: `oauth---${email}`,
      credentials: {
        email, access_token: accessToken, refresh_token: "fixture-refresh", id_token: "fixture-id",
      },
    }],
  }));
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(10);
  }
  throw new Error("等待结果发布竞态测试状态超时");
}
