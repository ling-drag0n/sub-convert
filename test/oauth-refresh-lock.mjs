import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withOAuthRefreshLock } from "../src/oauth-refresh-lock.mjs";
import { createOAuthService } from "../src/studio-network/oauth.mjs";

test("刷新互斥按 RT 或路径生效，独立事务可以重叠", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-lock-"));
  const options = {
    directory, endpoint: "http://127.0.0.1/oauth/token", clientId: "fixture-client",
    refreshToken: "PRIVATE_RT_FIXTURE", paths: [path.join(directory, "output.json")],
  };
  let release;
  let entered;
  const pending = new Promise((resolve) => { release = resolve; });
  const ready = new Promise((resolve) => { entered = resolve; });
  const first = withOAuthRefreshLock(options, async () => {
    entered();
    await pending;
    return "first";
  });
  try {
    await ready;
    await assert.rejects(withOAuthRefreshLock({ ...options, paths: [] }, () => {
      assert.fail("同 RT 不得执行第二次请求");
    }), { code: "OAUTH_REFRESH_IN_PROGRESS" });
    await assert.rejects(withOAuthRefreshLock({ ...options, refreshToken: "another" }, () => {
      assert.fail("相同输出不得并发写入");
    }), { code: "OAUTH_REFRESH_IN_PROGRESS" });
    assert.equal(await withOAuthRefreshLock({
      ...options, refreshToken: "another", paths: [],
    }, async () => "parallel"), "parallel");
    const entries = await fs.readdir(directory);
    assert.ok(entries.every((entry) => /^[0-9a-f]{64}$/.test(entry)));
    for (const entry of entries) {
      assert.doesNotMatch(await fs.readFile(path.join(directory, entry, "owner.json"), "utf8"), /PRIVATE_RT_FIXTURE/);
    }
  } finally {
    release();
    await first;
  }
  try {
    assert.deepEqual(await fs.readdir(directory), []);
    await assert.rejects(withOAuthRefreshLock(options, async () => {
      throw new Error("fixture-failure");
    }), /fixture-failure/);
    assert.deepEqual(await fs.readdir(directory), []);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("Studio 与 CLI 使用同一刷新锁，不因多入口重复消费 RT", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-studio-refresh-lock-"));
  let release;
  let entered;
  const pending = new Promise((resolve) => { release = resolve; });
  const ready = new Promise((resolve) => { entered = resolve; });
  let calls = 0;
  const endpoint = "http://127.0.0.1/oauth/token";
  const service = createOAuthService({
    env: { STUDIO_OPENAI_TOKEN_URL: endpoint, SUB_CONVERT_OAUTH_LOCK_ROOT: directory },
    async postJson() {
      calls += 1;
      entered();
      await pending;
      return { access_token: "AT-NEXT", refresh_token: "RT-NEXT" };
    },
  });
  const first = service.refresh({ provider: "openai", refresh_token: "RT-FIXTURE", client_id: "client" });
  try {
    await ready;
    await assert.rejects(withOAuthRefreshLock({
      directory, endpoint, clientId: "client", refreshToken: "RT-FIXTURE",
    }, () => assert.fail("多入口不得重复换票")), { code: "OAUTH_REFRESH_IN_PROGRESS" });
    await assert.rejects(service.refresh({
      provider: "openai", refresh_token: "RT-FIXTURE", client_id: "client",
    }), { code: "OAUTH_REFRESH_IN_PROGRESS" });
    assert.equal(calls, 1);
  } finally {
    release();
    await first;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("请求结果不确定时阻止旧 RT 重放，明确拒绝则释放锁", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-uncertain-"));
  const options = {
    directory, endpoint: "http://127.0.0.1/oauth/token", clientId: "fixture-client",
    refreshToken: "fixture-uncertain-rt", paths: [path.join(directory, "output.json")],
  };
  try {
    await assert.rejects(withOAuthRefreshLock(options, async ({ markRequestStarted }) => {
      markRequestStarted();
      throw Object.assign(new Error("fixture-timeout"), { code: "OAUTH_TOKEN_TIMEOUT" });
    }), { code: "OAUTH_TOKEN_TIMEOUT" });
    await assert.rejects(withOAuthRefreshLock(options, async () => {
      assert.fail("结果不确定时不能再次提交旧 RT");
    }), { code: "OAUTH_REFRESH_OUTCOME_UNKNOWN" });
    assert.equal(await withOAuthRefreshLock({
      ...options, refreshToken: "fixture-new-rt",
    }, async () => "new"), "new", "目标锁已释放，新 RT 仍可使用");

    const rejectedOptions = { ...options, refreshToken: "fixture-rejected-rt" };
    await assert.rejects(withOAuthRefreshLock(rejectedOptions, async ({ markRequestStarted, markRejected }) => {
      markRequestStarted();
      markRejected();
      throw new Error("fixture-rejected");
    }), /fixture-rejected/);
    assert.equal(await withOAuthRefreshLock(rejectedOptions, async () => "released"), "released");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("本地预发送失败释放 RT 锁，清理失败附加到主错误", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-pre-send-"));
  const cleanupDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-cleanup-"));
  const options = {
    directory, endpoint: "http://127.0.0.1/oauth/token", clientId: "fixture-client",
    refreshToken: "fixture-pre-send-rt",
  };
  try {
    await assert.rejects(withOAuthRefreshLock(options, async ({ markRequestStarted }) => {
      markRequestStarted();
      throw Object.assign(new Error("dns failed before send"), {
        code: "network_error",
        cause: Object.assign(new Error("getaddrinfo ENOTFOUND fixture"), { code: "ENOTFOUND" }),
      });
    }), { code: "network_error" });
    assert.equal(await withOAuthRefreshLock(options, async () => "reusable"), "reusable");
    await assert.rejects(withOAuthRefreshLock(options, async ({ markRequestStarted }) => {
      markRequestStarted();
      throw Object.assign(new Error("PROXY_CONNECTION_RETRY: connection refused"), {
        code: "PROXY_CONNECTION_RETRY",
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });
    }), { code: "PROXY_CONNECTION_RETRY" });
    await assert.rejects(withOAuthRefreshLock(options, async () => "must stay locked"), {
      code: "OAUTH_REFRESH_OUTCOME_UNKNOWN",
    });

    const cleanupOptions = {
      ...options, directory: cleanupDirectory, refreshToken: "fixture-cleanup-rt",
    };
    await assert.rejects(withOAuthRefreshLock(cleanupOptions, async ({ markRequestStarted }) => {
      const [entry] = await fs.readdir(cleanupDirectory);
      markRequestStarted();
      await fs.rm(path.join(cleanupDirectory, entry, "owner.json"), { force: true });
      await fs.mkdir(path.join(cleanupDirectory, entry, "owner.json"));
      throw new Error("primary failure");
    }), (error) => {
      assert.equal(error.message, "primary failure");
      assert.ok(error.cleanupError?.code);
      return true;
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(cleanupDirectory, { recursive: true, force: true });
  }
});

test("Studio 预发送网络错误释放锁，超时保留 outcome_unknown", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-boundary-"));
  try {
    let calls = 0;
    const service = createOAuthService({
      env: {
        STUDIO_OPENAI_TOKEN_URL: "http://127.0.0.1/oauth/token",
        SUB_CONVERT_OAUTH_LOCK_ROOT: directory,
      },
      async postJson() {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("dns failed"), {
          code: "network_error",
          status: 0,
          cause: Object.assign(new Error("getaddrinfo ENOTFOUND fixture"), { code: "ENOTFOUND" }),
        });
        return { access_token: "AT-NEXT", refresh_token: "RT-NEXT" };
      },
    });
    await assert.rejects(service.refresh({
      provider: "openai", refresh_token: "RT-FIXTURE", client_id: "client",
    }), { code: "network_error" });
    assert.equal((await service.refresh({
      provider: "openai", refresh_token: "RT-FIXTURE", client_id: "client",
    })).access_token, "AT-NEXT");

    const timeoutService = createOAuthService({
      env: {
        STUDIO_OPENAI_TOKEN_URL: "http://127.0.0.1/oauth/token",
        SUB_CONVERT_OAUTH_LOCK_ROOT: directory,
      },
      async postJson() {
        throw Object.assign(new Error("timeout"), { code: "timeout", status: 0 });
      },
    });
    await assert.rejects(timeoutService.refresh({
      provider: "openai", refresh_token: "RT-TIMEOUT", client_id: "client",
    }), { code: "timeout" });
    await assert.rejects(timeoutService.refresh({
      provider: "openai", refresh_token: "RT-TIMEOUT", client_id: "client",
    }), { code: "OAUTH_REFRESH_OUTCOME_UNKNOWN" });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
