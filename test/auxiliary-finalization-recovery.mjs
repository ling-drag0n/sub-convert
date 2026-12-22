import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAuxiliaryJobs } from "../src/console/application/auxiliary-jobs.mjs";
import { createJobExecution } from "../src/console/application/job-execution.mjs";

for (const mode of ["password_add", "totp_setup"]) {
  for (const fault of ["credentials", "metadata"]) {
    test(`${mode} 在 ${fault} 落盘失败后保留恢复材料并可补偿`, { timeout: 10_000 }, async (t) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "auxiliary-finalization-"));
      t.after(() => fs.rm(root, { recursive: true, force: true }));

      const operationId = `${mode}-${fault}-operation`;
      const password = "fixture-new-password";
      const resultPath = path.join(root, `${mode}-result.json`);
      const job = createJob({
        operationId,
        status: "starting",
        queueRunId: "queue-run-1",
        runMode: mode,
        outputPath: path.join(root, "authorization.json"),
        ...(mode === "password_add"
          ? {
            passwordAddResultPath: resultPath,
            pendingNewPassword: password,
            passwordAddResumesAuthorization: false,
          }
          : {
            totpResultPath: resultPath,
            totpSetupResumesAuthorization: false,
          }),
      });

      let injected = false;
      let saveCredentialsCalls = 0;
      let saveMetadataCalls = 0;
      const persistence = {
        async saveCredentials() {
          saveCredentialsCalls += 1;
          if (injected && fault === "credentials") {
            injected = false;
            throw new Error("fixture credentials unavailable");
          }
        },
        async saveMetadata() {
          saveMetadataCalls += 1;
          if (injected && fault === "metadata") {
            injected = false;
            throw new Error("fixture metadata unavailable");
          }
        },
      };
      const auxiliary = createAuxiliaryJobs({
        persistence,
        input: {
          normalizeTotpSecret(value) {
            const normalized = String(value || "").replace(/\s/g, "").toUpperCase();
            if (!/^[A-Z2-7]+$/.test(normalized)) throw new Error("invalid totp");
            return normalized;
          },
        },
        mail: { stop() {} },
        sms: { release() {} },
        enqueue() {},
        resetRun() {},
      });

      let child;
      const runner = {
        start() {
          child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdin = { write() {} };
          child.kill = () => {};
          return child;
        },
        terminate(target, signal) {
          return target.kill(signal);
        },
      };
      let finishScheduled;
      const scheduled = new Promise((resolve) => { finishScheduled = resolve; });
      let scheduleCalls = 0;
      let successCalls = 0;
      const execution = createJobExecution({
        config: { protocolScript: "fixture-protocol", workspaceRoot: root },
        persistence,
        mail: {
          baseline: async () => {},
          stop() {},
          poll() {},
        },
        sms: {
          release() {},
          stop() {},
          poll() {},
          complete() {},
        },
        auxiliary,
        runner,
        withLock: async (_email, operation) => operation(),
        enqueue() {},
        schedule() {
          scheduleCalls += 1;
          finishScheduled();
        },
        commands: {
          fallback: async () => {},
          submitLocked: async () => {},
          requestCancel() { return { mode }; },
          cancel: async () => {},
        },
        selectFingerprintProfile: async () => "chrome146",
        getProxyPool: () => "http://proxy.fixture:8080",
        onSuccess: async () => { successCalls += 1; },
        onFailure: async () => {},
      });
      t.after(() => execution.close());

      await writeResult(mode, resultPath, job, password);
      await execution.prepare(job, mode, job.queueRunId);
      assert.ok(child, "协议进程应在执行身份持久化后启动");
      const runId = job.runId;
      // 只在上游操作已完成后的收尾阶段注入故障，不干扰执行身份登记。
      injected = true;
      await writeResult(mode, resultPath, job, password);
      child.emit("close", 0, null);
      await scheduled;
      await execution.close();

      assert.equal(successCalls, 0);
      assert.equal(injected, false, "收尾阶段必须实际触发目标故障");
      assert.equal(scheduleCalls, 1);
      assert.equal(job.operationId, operationId);
      assert.equal(job.status, "finalizing");
      assert.equal(await exists(resultPath), true);
      if (mode === "password_add") {
        assert.equal(job.pendingNewPassword, password);
      }
      assert.ok(saveCredentialsCalls >= 1);
      assert.ok(saveMetadataCalls >= (fault === "metadata" ? 1 : 0));
      assert.equal(job.runId === runId || job.runId === null, true);
      await assert.rejects(mode === "password_add" ? auxiliary.startPassword(job) : auxiliary.startTotp(job));

      injected = false;
      if (mode === "password_add") await auxiliary.finishPassword(job, 0, null);
      else await auxiliary.finishTotp(job, 0, null);
      assert.equal(await exists(resultPath), false);
    });
  }
}

async function writeResult(mode, resultPath, job, password) {
  const result = mode === "password_add"
    ? {
      version: 1,
      email: job.email,
      scope: job.scope,
      operation_id: job.operationId,
      password,
    }
    : {
      version: 1,
      email: job.email,
      scope: job.scope,
      operation_id: job.operationId,
      secret: "NB2W45DFOIZAQWER",
      otpauth_uri: `otpauth://totp/fixture:${job.email}?secret=NB2W45DFOIZAQWER`,
      activation_succeeded: true,
      activation_mode: "automatic",
    };
  await fs.writeFile(resultPath, JSON.stringify(result));
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function createJob(overrides) {
  return {
    id: "job-1",
    scope: "key:fixture",
    operationId: "fixture-operation",
    email: "account@example.com",
    status: "starting",
    resultSaved: true,
    logs: "",
    proxyUrl: null,
    password: "",
    hasPasswordCredential: false,
    loginMode: "password",
    totpSecret: "",
    hasTotpCredential: false,
    totpKnownEnabled: false,
    loginCheckpointAvailable: false,
    autoRepairBlocked: false,
    proxySessionAttemptIds: new Set(),
    ...overrides,
  };
}
