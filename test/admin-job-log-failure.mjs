import assert from "node:assert/strict";
import test from "node:test";
import { createJobService } from "../src/console/application/job-service.mjs";
import { createJobLocks } from "../src/console/application/job-locks.mjs";

test("清空日志写入失败时恢复旧内容，并保留写入期间的新输出", async (t) => {
  const job = {
    id: "log-failure", scope: "key:owner", email: "logs@example.test",
    status: "completed", logs: "before-clear\n", resultSaved: true,
  };
  let shouldFail = true;
  let savedLogs;
  const noop = () => {};
  const service = createJobService({
    jobs: new Map([[job.id, job]]),
    locks: createJobLocks(),
    config: { outputRoot: process.cwd() },
    repository: { ensureJobDirectory: noop, removeJobDirectory: noop },
    persistence: {
      insert: noop,
      saveCredentials: noop,
      async saveMetadata(current) {
        assert.equal(current, job);
        await Promise.resolve();
        if (shouldFail) {
          current.logs += "during-clear\n";
          throw new Error("fixture database write failed");
        }
        savedLogs = current.logs;
      },
    },
    input: { normalizeLoginCredentials: (value) => value, normalizeTotpSecret: (value) => value },
    mail: { baseline: noop, stop: noop, poll: noop, close: noop },
    sms: { release: noop, stop: noop, poll: noop, complete: noop, close: noop },
    runner: { start: noop, terminate: noop },
    access: {
      requireAdmin(principal) { assert.equal(principal.kind, "admin"); },
      getSettings: () => ({ limits: {}, integrations: {} }),
    },
    fingerprints: { select: noop },
    isClosing: () => false,
  });
  t.after(() => service.close());
  const tasks = service.forPrincipal({ kind: "admin", scope: "admin:admin" });

  await assert.rejects(tasks.clearLogs(job), /fixture database write failed/);
  assert.equal(job.logs, "before-clear\nduring-clear\n");
  assert.equal(job.resultSaved, true);
  assert.equal(job.status, "completed");

  shouldFail = false;
  assert.deepEqual(await tasks.clearLogs(job), { id: job.id, logs: "" });
  assert.equal(savedLogs, "");
  assert.equal(job.resultSaved, true);
});
