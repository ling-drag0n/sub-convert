import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { fetchMailboxOtpCandidates } from "../src/mail-otp.mjs";
import { createMailAutomation } from "../src/console/application/mail-automation.mjs";

test("邮件请求区分调用方取消和自身超时", { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  const pending = fetchMailboxOtpCandidates("http://mail.example.test/fixture", {
    signal: controller.signal,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(fetchMailboxOtpCandidates("http://mail.example.test/fixture", {
    timeoutMs: 10,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  }), /收码接口请求超时/);
});

test("关闭邮件服务会中断正在读取的基线请求", { timeout: 5_000 }, async (t) => {
  let requestArrived;
  const arrived = new Promise((resolve) => { requestArrived = resolve; });
  const server = http.createServer(() => requestArrived());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const mail = createMailAutomation({ submitCode: async () => assert.fail("基线读取不应提交验证码") });
  t.after(() => mail.close());
  const job = {
    mailApiUrl: `http://127.0.0.1:${server.address().port}/mail`,
    mailSeenCandidateKeys: new Set(), logs: "",
  };
  const baseline = mail.baseline(job);
  await arrived;
  await mail.close();
  await baseline;
  assert.equal(job.mailSeenCandidateKeys.size, 0);
  assert.equal(job.mailPollRunning, false);
});
