import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createStudioCompat } from "../src/studio-compat.mjs";
import { startRelogin } from "../web/src/studio/api/relogin.mjs";
import { describeReloginFailure } from "../web/src/studio/domain/relogin-errors.mjs";

const ACCOUNT_UNAVAILABLE_MESSAGE = "You do not have an account because it has been deleted or deactivated. If you believe this was an error, please contact us through our help center at help.openai.com.";
const CLIENT_ID = "client-account-error-000001";

async function fixture(template, options = {}) {
  const jobs = [];
  let sequence = 0;
  let cancelCalls = 0;
  const sendJson = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const adapter = createStudioCompat({
    readJson: async (req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      return JSON.parse(body);
    },
    sendJson,
    withEmailJobLock: (_email, operation) => operation(),
    access: { require() {} },
    startStudio: async (email) => {
      const id = String(++sequence);
      const job = {
        ...structuredClone(template),
        id,
        operationId: `operation-${id}`,
        email,
        authorizationMode: "oauth",
      };
      jobs.push(job);
      return job;
    },
    submitJobInput: async () => {},
    cancelJob: async (job) => {
      cancelCalls += 1;
      job.status = "canceled";
      job.prompt = "流程已取消";
      return job.status;
    },
    publicJob: (job) => job,
    network: { capabilities: () => ({}) },
    pollIntervalMs: 1,
    maxWaitMs: options.maxWaitMs || 50,
    challengeTtlMs: 100,
    sweepIntervalMs: 10,
  });
  const server = http.createServer((req, res) => {
    void adapter.handle(req, res, new URL(req.url, "http://localhost"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const mockHTTP = (url, init) => fetch(new URL(url, base), init);
  const invoke = async (body) => {
    const response = await mockHTTP("/api/v1/relogin", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-studio-client": CLIENT_ID,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    const lines = text.trim().split("\n").map((line) => JSON.parse(line));
    return { response, lines, payload: lines.at(-1)?.payload };
  };
  const start = () => startRelogin({
    email: "account-error@example.test",
    authMode: "password",
    password: "FIXTURE_PASSWORD",
  }, { fetchImpl: mockHTTP, timeoutMs: 1000 });
  return {
    jobs,
    invoke,
    start,
    get cancelCalls() { return cancelCalls; },
    async close() {
      await adapter.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const startBody = {
  action: "start",
  email: "account-error@example.test",
  auth_mode: "password",
  password: "FIXTURE_PASSWORD",
};

test("账号删除或停用终态映射为 account_unavailable 并保留原文", { timeout: 60000 }, async () => {
  for (const status of ["canceled", "failed", "reauth_required"]) {
    const f = await fixture({
      status,
      lastError: ACCOUNT_UNAVAILABLE_MESSAGE,
      ...(status === "failed" ? {
        autoRepairBlocked: true,
        autoRepairBlockedReason: ACCOUNT_UNAVAILABLE_MESSAGE,
      } : {}),
    });
    try {
      const result = await f.invoke(startBody);
      assert.equal(result.lines.at(-1).type, "result");
      assert.deepEqual(result.payload.error, {
        code: "account_unavailable",
        message: ACCOUNT_UNAVAILABLE_MESSAGE,
        retryable: false,
      });
      assert.equal(f.cancelCalls, 0);
      assert.equal(f.jobs[0].status, status);
      assert.equal(f.jobs[0].lastError, ACCOUNT_UNAVAILABLE_MESSAGE);
      if (status === "failed") {
        assert.equal(f.jobs[0].autoRepairBlockedReason, ACCOUNT_UNAVAILABLE_MESSAGE);
      }
    } finally {
      await f.close();
    }
  }
});

test("autoRepairBlocked 无 lastError 时使用账号停用原因", { timeout: 60000 }, async () => {
  const f = await fixture({
    status: "failed",
    lastError: "",
    autoRepairBlocked: true,
    autoRepairBlockedReason: ACCOUNT_UNAVAILABLE_MESSAGE,
  });
  try {
    const result = await f.invoke(startBody);
    assert.deepEqual(result.payload.error, {
      code: "account_unavailable",
      message: ACCOUNT_UNAVAILABLE_MESSAGE,
      retryable: false,
    });
    assert.equal(f.cancelCalls, 0);
    assert.equal(f.jobs[0].status, "failed");
    assert.equal(f.jobs[0].autoRepairBlockedReason, ACCOUNT_UNAVAILABLE_MESSAGE);
  } finally {
    await f.close();
  }
});

test("显式 account_deleted/account_deactivated 保持精确错误码", { timeout: 60000 }, async () => {
  for (const verificationFailure of ["account_deleted", "account_deactivated"]) {
    const f = await fixture({
      status: "failed",
      verificationFailure,
      lastError: ACCOUNT_UNAVAILABLE_MESSAGE,
    });
    try {
      const result = await f.invoke(startBody);
      assert.equal(result.payload.error.code, verificationFailure);
      assert.equal(result.payload.error.message, ACCOUNT_UNAVAILABLE_MESSAGE);
      assert.equal(result.payload.error.retryable, false);
      assert.equal(f.cancelCalls, 0);
      assert.equal(f.jobs[0].status, "failed");
      assert.equal(f.jobs[0].lastError, ACCOUNT_UNAVAILABLE_MESSAGE);
    } finally {
      await f.close();
    }
  }
});

test("用户主动取消且没有账号原文仍返回 cancelled", { timeout: 60000 }, async () => {
  const f = await fixture({ status: "canceled", lastError: "" });
  try {
    const result = await f.invoke(startBody);
    assert.equal(result.payload.error.code, "cancelled");
    assert.notEqual(result.payload.error.code, "account_unavailable");
    assert.equal(f.cancelCalls, 0);
    assert.equal(f.jobs[0].status, "canceled");
    assert.equal(f.jobs[0].lastError, "");
    assert.equal(f.jobs[0].prompt, undefined);
  } finally {
    await f.close();
  }
});

test("超时文本优先于账号删除或停用判定", { timeout: 60000 }, async () => {
  const f = await fixture({
    status: "failed",
    lastError: `timed out: ${ACCOUNT_UNAVAILABLE_MESSAGE}`,
  });
  try {
    const result = await f.invoke(startBody);
    assert.equal(result.payload.error.code, "task_timeout");
    assert.equal(f.cancelCalls, 0);
    assert.equal(f.jobs[0].status, "failed");
    assert.equal(f.jobs[0].lastError, `timed out: ${ACCOUNT_UNAVAILABLE_MESSAGE}`);
  } finally {
    await f.close();
  }
});

test("startRelogin 与 describeReloginFailure 往返保留 message/detail", { timeout: 60000 }, async () => {
  const f = await fixture({ status: "failed", lastError: ACCOUNT_UNAVAILABLE_MESSAGE });
  try {
    let error;
    try {
      await f.start();
      assert.fail("startRelogin 应返回账号不可用错误");
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.code, "account_unavailable");
    assert.equal(error.message, ACCOUNT_UNAVAILABLE_MESSAGE);
    assert.equal(typeof error.detail, "string");
    const described = describeReloginFailure(error);
    assert.equal(described.code, "account_unavailable");
    assert.equal(described.detail, ACCOUNT_UNAVAILABLE_MESSAGE);
    const repeated = describeReloginFailure(described);
    assert.equal(repeated.code, "account_unavailable");
    assert.equal(repeated.reason, described.reason);
    assert.equal(repeated.detail, ACCOUNT_UNAVAILABLE_MESSAGE);
    assert.equal(f.cancelCalls, 0);
    assert.equal(f.jobs[0].status, "failed");
    assert.equal(f.jobs[0].lastError, ACCOUNT_UNAVAILABLE_MESSAGE);
  } finally {
    await f.close();
  }
});

test("运行中任务等待超时仍执行取消清理", { timeout: 60000 }, async () => {
  const f = await fixture({ status: "working", lastError: "" }, { maxWaitMs: 5 });
  try {
    const result = await f.invoke(startBody);
    assert.equal(result.payload.error.code, "task_timeout");
    assert.equal(f.cancelCalls, 1);
    assert.equal(f.jobs[0].status, "canceled");
    assert.equal(f.jobs[0].prompt, "流程已取消");
  } finally {
    await f.close();
  }
});
