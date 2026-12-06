import assert from "node:assert/strict";
import test from "node:test";

import { createJobLocks } from "../src/console/application/job-locks.mjs";
import { createJobService } from "../src/console/application/job-service.mjs";

const principal = {
  kind: "guest",
  id: "guest-fingerprint-admission",
  scope: "guest:guest-fingerprint-admission",
  modules: ["authorization"],
  maxConcurrency: 1,
};

test("无候选或固定 Profile 不受支持时在创建任务前拒绝", async (t) => {
  let checks = 0;
  let inserts = 0;
  let runnerStarts = 0;
  const jobs = new Map();
  const access = {
    getSettings: () => ({
      limits: {
        protocol: 20,
        network: 20,
        queue: 100,
        keyQueue: 100,
        guestQueue: 100,
        guestConcurrency: 1,
      },
      integrations: { proxyUrl: null },
    }),
    require() {},
    requireAdmin() {},
    async assertFingerprintConfiguration() {
      checks += 1;
      throw Object.assign(new Error("没有可用的桌面 Chrome 指纹"), {
        status: 400,
        code: "FINGERPRINT_CONFIG_INVALID",
      });
    },
    async checkScope() {
      return principal;
    },
  };
  const persistence = {
    async saveMetadata() {},
    async saveCredentials() {},
    async insert() {
      inserts += 1;
    },
    async remove() {
      return 0;
    },
    async get() {
      return null;
    },
    async find() {
      return null;
    },
    async query() {
      return {
        jobs: [],
        pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
        stats: { active: 0, queued: 0, completed: 0 },
      };
    },
    async selection() {
      return { selection: [], nextCursor: null };
    },
  };
  const mail = {
    async baseline() {},
    stop() {},
    async poll() {},
    getConfig: () => ({}),
    async close() {},
  };
  const sms = {
    release() {},
    stop() {},
    async poll() {},
    complete() {},
    async acquire() {},
    async close() {},
  };
  const service = createJobService({
    jobs,
    locks: createJobLocks(),
    config: {
      outputRoot: process.cwd(),
      workspaceRoot: process.cwd(),
      protocolScript: "protocol-fixture.mjs",
    },
    repository: {
      async ensureJobDirectory() {},
      async removeJobDirectory() {},
    },
    persistence,
    input: {
      normalizeTotpSecret: (value) => String(value || "").trim(),
      normalizeLoginCredentials: () => ({
        password: "",
        totpSecret: "",
        mailApiUrl: "",
        mailRequestBody: "",
      }),
    },
    mail,
    sms,
    runner: {
      start() {
        runnerStarts += 1;
        throw new Error("runner must not start");
      },
      terminate() {},
    },
    access,
    fingerprints: {
      select: async () => {
        throw new Error("selector must not run");
      },
    },
    isClosing: () => false,
    onSuccess: async () => {},
    onFailure: async () => {},
  });
  t.after(() => service.close());

  await assert.rejects(
    () => service.forPrincipal(principal).create({
      email: "missing-profile@example.test",
    }),
    (error) => error.status === 400 && error.code === "FINGERPRINT_CONFIG_INVALID",
  );
  await assert.rejects(
    () => service.startStudio(
      "unsupported-fixed@example.test",
      {},
      principal,
    ),
    (error) => error.status === 400 && error.code === "FINGERPRINT_CONFIG_INVALID",
  );

  assert.equal(checks, 2);
  assert.equal(inserts, 0);
  assert.equal(runnerStarts, 0);
  assert.equal(jobs.size, 0);
});
