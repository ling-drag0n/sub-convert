import assert from "node:assert/strict";
import test from "node:test";
import { createMailAutomation } from "../src/console/application/mail-automation.mjs";

const PICKUP_URL = "https://icmail.jipwo.com/v1/code?token=TOKEN";
const LIST_URL = "https://icmail.jipwo.com/v1/inbox/messages";
const REQUESTED_AT = Date.parse("2026-12-28T09:11:20Z");

function json(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function summary(cursor, receivedAt) {
  return {
    subject: "Your temporary ChatGPT login code",
    received_at: receivedAt,
    cursor,
  };
}

function detail(message, code) {
  return {
    ...message,
    from: "ChatGPT <noreply@example.test>",
    body: `Enter this temporary verification code to continue: ${code}.\nChatGPT Log-in Code\n${code}`,
    body_html: `<html><body><h1>${code}</h1></body></html>`,
    body_status: "available",
    truncated: false,
  };
}

test("ICMail 基线后持续读取列表和正文，仅提交本次请求之后的新验证码", { timeout: 5_000 }, async (t) => {
  const old = summary(5, "2026-12-28T06:43:27Z");
  const unseenOld = summary(12, "2026-12-28T09:11:10Z");
  const fresh = summary(13, "2026-12-28T09:11:25Z");
  const details = new Map([
    [5, detail(old, "870009")],
    [12, detail(unseenOld, "111111")],
    [13, detail(fresh, "844903")],
  ]);
  const calls = [];
  const submissions = [];
  let listReads = 0;
  const mail = createMailAutomation({
    pollIntervalMs: 5,
    timeoutMs: 1_000,
    fetchForRequest: (context) => async (url, init) => {
      assert.equal(context.url, PICKUP_URL);
      const headers = new Headers(init.headers);
      assert.equal(headers.get("authorization"), "Bearer TOKEN");
      assert.equal(headers.get("x-icmail-view"), "pickup");
      assert.equal(init.method, "GET");
      assert.equal(init.cache, "no-store");
      calls.push(String(url));
      if (String(url) === LIST_URL) {
        listReads += 1;
        const messages = listReads <= 2 ? [old]
          : listReads === 3 ? [unseenOld, old] : [old, fresh, unseenOld];
        return json({ email: "fixture@example.test", messages, next_before: null });
      }
      const cursor = Number(String(url).slice(`${LIST_URL}/`.length));
      assert.ok(details.has(cursor), `未预期的正文请求：${url}`);
      return json(details.get(cursor));
    },
    submitCode: async (job, candidate, token) => {
      assert.equal(token, job.mailPollToken, "自动提交必须沿用当前收码轮次标识");
      assert.equal(typeof token, "string");
      assert.ok(token.length > 0);
      submissions.push(candidate);
      job.mailSeenCandidateKeys.add(candidate.key);
      job.mailStatus = "found";
    },
  });
  t.after(() => mail.close());
  const job = {
    status: "starting",
    child: null,
    mailApiUrl: PICKUP_URL,
    mailIntegration: { source: "personal", config: {} },
    mailOtpRequestedAt: REQUESTED_AT,
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    logs: "",
  };

  await mail.baseline(job);
  assert.equal(job.mailStatus, "ready");
  assert.equal(job.mailSeenCandidateKeys.size, 1, "基线应记录旧邮件唯一标识");
  const baselineKey = [...job.mailSeenCandidateKeys][0];
  assert.equal(submissions.length, 0, "基线请求不得提交旧验证码");

  job.status = "email_otp";
  job.child = {};
  await mail.poll(job);

  assert.equal(listReads, 4, "基线后应跨多轮读取列表，直到新邮件出现");
  assert.deepEqual(calls, [
    LIST_URL, `${LIST_URL}/5`,
    LIST_URL, `${LIST_URL}/5`,
    LIST_URL, `${LIST_URL}/12`,
    LIST_URL, `${LIST_URL}/13`,
  ]);
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].code, "844903");
  assert.equal(submissions[0].receivedAt, Date.parse(fresh.received_at));
  assert.notEqual(submissions[0].key, baselineKey);
  assert.equal(job.mailSeenCandidateKeys.has(baselineKey), true);
  assert.equal(job.mailSeenCandidateKeys.size, 2);
  assert.equal(job.mailPollAttempts, 3);
  assert.equal(job.mailStatus, "found");
  assert.equal(job.mailApiError, null);
  assert.equal(job.mailPollRunning, false);
  assert.equal(job.mailPollToken, null);
});
