import assert from "node:assert/strict";
import test from "node:test";
import { createNetworkAdmission } from "../src/access/network-admission.mjs";
import { createStudioNetwork } from "../src/studio-network.mjs";

const principal = {
  kind: "key",
  id: "key-a",
  scope: "key:key-a",
  maxConcurrency: 1,
  expiresAt: Date.now() + 60_000,
};

const admissionStub = {
  run({ operation, signal }) {
    return operation(signal);
  },
};

test("网络许可把协议占用计入工作区并发", async () => {
  const admission = createNetworkAdmission({
    maxConcurrency: 3,
    countProtocol: (scope) => scope === "key:key-a" ? 2 : 0,
    checkScope: async () => true,
  });
  const first = admission.run({
    principal: { ...principal, maxConcurrency: 3 },
    module: "probe",
    operation: async (signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason || new Error("aborted")), { once: true });
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(
    admission.run({
      principal: { ...principal, maxConcurrency: 3 },
      module: "probe",
      operation: async () => "not-started",
    }),
    (error) => error.status === 429 && error.code === "workspace_concurrency_limited",
  );
  await admission.close();
  await assert.rejects(first);
});

test("工作区撤权会中止在途网络请求", async () => {
  let allowed = true;
  const admission = createNetworkAdmission({
    maxConcurrency: 2,
    checkScope: async () => allowed,
  });
  let aborted = false;
  const running = admission.run({
    principal,
    module: "probe",
    operation: (signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(Object.assign(new Error("aborted"), { code: "aborted" }));
      }, { once: true });
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  allowed = false;
  await admission.reconcile("key:key-a", "probe");
  await assert.rejects(running, /aborted/);
  assert.equal(aborted, true);
});

test("恢复 ID 同时绑定页面客户端和工作区", async () => {
  const released = [];
  const network = createStudioNetwork({
    access: { require() {} },
    admission: admissionStub,
    env: {
      STUDIO_PROBE_URL: "https://fixture.test/probe",
      STUDIO_PROBE_RECOVERY_URL: "https://fixture.test/recovery",
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith("/recovery")) {
        released.push(JSON.parse(options.body).recovery_id);
        return new Response(JSON.stringify({ released: true }), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        error: { code: "auth_failed", message: "expired", recovery_id: "upstream-recovery" },
      }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    },
  });
  let recoveryId;
  await assert.rejects(
    network.probe({ access_token: "fixture" }, { clientId: "client-a", principal }),
    (error) => {
      recoveryId = error.recovery_id;
      return error.requires_relogin === true;
    },
  );
  await assert.rejects(
    network.releaseRecovery(
      { recovery_id: recoveryId },
      { clientId: "client-a", principal: { ...principal, scope: "key:key-b" } },
    ),
    (error) => error.code === "recovery_not_owned" && error.status === 403,
  );
  const result = await network.releaseRecovery(
    { recovery_id: recoveryId },
    { clientId: "client-a", principal },
  );
  assert.equal(result.released, true);
  assert.deepEqual(released, ["upstream-recovery"]);
});

test("网络入口在副作用前检查模块权限并透传 principal 到本地 MFA", async () => {
  const calls = [];
  const access = {
    require(received, module) {
      calls.push([received.scope, module]);
    },
  };
  const network = createStudioNetwork({
    access,
    admission: admissionStub,
    loadMfaSecret: async (_email, received) => {
      assert.equal(received.scope, principal.scope);
      return "JBSWY3DPEHPK3PXP";
    },
  });
  const result = await network.lookup({ email: "scope@example.test" }, { principal });
  assert.equal(result.found, true);
  assert.deepEqual(calls, [["key:key-a", "online_mfa"]]);
});

test("网络许可读取动态全局并发并拒绝跨工作区超载", async () => {
  let limit = 1;
  const admission = createNetworkAdmission({
    maxConcurrency: () => limit,
    checkScope: async () => true,
  });
  const first = admission.run({
    principal: { ...principal, scope: "key:first", maxConcurrency: 3 },
    module: "probe",
    operation: (signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(
    admission.run({
      principal: { ...principal, scope: "key:second", maxConcurrency: 3 },
      module: "probe",
      operation: async () => "not-started",
    }),
    (error) => error.status === 429 && error.code === "network_capacity_limited",
  );
  limit = 2;
  const second = admission.run({
    principal: { ...principal, scope: "key:second", maxConcurrency: 3 },
    module: "probe",
    operation: (signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  await admission.close();
  await Promise.allSettled([first, second]);
});
