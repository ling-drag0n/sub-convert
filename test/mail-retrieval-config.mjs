import assert from "node:assert/strict";
import test from "node:test";
import { normalizeMailRequestConfig } from "../src/console/domain/mail-config.mjs";
import { createIntegrationSettings } from "../src/console/application/integration-settings.mjs";
import { createMailAutomation } from "../src/console/application/mail-automation.mjs";

const LIST_URL = "https://mail.fixture.test/letters";
const DETAIL_URL = "/read/{id}";
const MESSAGES_PATH = "payload.letters";
const REQUESTED_AT = Date.parse("2026-12-28T10:00:00Z");

function json(value) {
  return new Response(JSON.stringify(value), {
    status: 200, headers: { "content-type": "application/json" },
  });
}

test("邮件配置保留列表和正文规则，空规则保持原直接取码契约", () => {
  const config = normalizeMailRequestConfig({
    method: "GET", url: LIST_URL,
    detailUrl: ` ${DETAIL_URL} `, messagesPath: ` ${MESSAGES_PATH} `,
    headers: { Authorization: "Bearer FIXTURE" },
  });
  assert.deepEqual(config, {
    method: "GET", url: LIST_URL,
    headers: { authorization: "Bearer FIXTURE" },
    detailUrl: DETAIL_URL, messagesPath: MESSAGES_PATH,
  });
  assert.deepEqual(normalizeMailRequestConfig({ detailUrl: "", messagesPath: "" }), {
    method: "GET", url: null, headers: {},
  });
});

test("非法邮件正文地址和列表路径返回 HTTP 400 配置错误", () => {
  for (const config of [
    { detailUrl: "/read/static" },
    { detailUrl: "ftp://mail.fixture.test/{id}" },
    { detailUrl: "javascript:{id}" },
    { messagesPath: "payload[letters]" },
  ]) {
    assert.throws(() => normalizeMailRequestConfig(config), { status: 400 });
  }
});

test("个人和后台集成快照均保留取件规则，后续配置变化不修改已有快照", () => {
  const config = {
    method: "GET", url: LIST_URL, headers: {},
    detailUrl: DETAIL_URL, messagesPath: MESSAGES_PATH,
  };
  const defaults = { integrations: { mail: config } };
  const resolver = createIntegrationSettings({ getSettings: () => defaults });
  const admin = resolver.mail(undefined, { kind: "admin", scope: "admin:admin" });
  const personal = resolver.mail({ source: "personal", config }, { kind: "key", scope: "key:fixture" });
  config.detailUrl = "/changed/{id}";
  config.messagesPath = "changed";
  for (const snapshot of [admin, personal]) {
    assert.equal(snapshot.config.detailUrl, DETAIL_URL);
    assert.equal(snapshot.config.messagesPath, MESSAGES_PATH);
  }
});

for (const method of ["GET", "POST"]) {
  test(`${method} 邮件基线与轮询通过通用列表和正文规则取码`, { timeout: 5_000 }, async (t) => {
    const calls = [];
    const contexts = [];
    const submissions = [];
    let listReads = 0;
    const mail = createMailAutomation({
      pollIntervalMs: 2, timeoutMs: 1_000,
      fetchForRequest: (context) => {
        contexts.push(context);
        return async (url, init) => {
          calls.push({ url: String(url), method: init.method, body: init.body });
          assert.equal(new Headers(init.headers).get("authorization"), "Bearer FIXTURE");
          if (String(url) === LIST_URL) {
            listReads += 1;
            const id = listReads === 1 ? "old" : "new";
            const received_at = new Date(REQUESTED_AT + (id === "old" ? -1_000 : 1_000)).toISOString();
            return json({ payload: { letters: [{ id, received_at }] } });
          }
          assert.ok(["https://mail.fixture.test/read/old", "https://mail.fixture.test/read/new"].includes(String(url)));
          assert.equal(init.method, "GET");
          return json({ body: `Your verification code is ${String(url).endsWith("/old") ? "111111" : "654321"}` });
        };
      },
      submitCode: async (job, candidate, token) => {
        assert.equal(token, job.mailPollToken);
        submissions.push(candidate);
        job.mailStatus = "found";
      },
    });
    t.after(() => mail.close());
    const job = {
      status: "starting", child: null,
      mailApiUrl: LIST_URL,
      mailRequestBody: method === "POST" ? "mailbox=fixture" : "",
      mailIntegration: { source: "personal", config: {
        method, url: LIST_URL,
        headers: { authorization: "Bearer FIXTURE" },
        detailUrl: DETAIL_URL, messagesPath: MESSAGES_PATH,
      } },
      mailSeenCandidateKeys: new Set(), mailCandidateCounts: new Map(), logs: "",
      mailOtpRequestedAt: REQUESTED_AT,
    };
    await mail.baseline(job);
    assert.equal(job.mailStatus, "ready", job.mailApiError);
    assert.equal(job.mailSeenCandidateKeys.size, 1);
    job.status = "email_otp";
    job.child = {};
    await mail.poll(job);
    assert.equal(submissions.length, 1, job.mailApiError);
    assert.equal(submissions[0].code, "654321");
    assert.equal(submissions[0].receivedAt, REQUESTED_AT + 1_000);
    assert.deepEqual(calls.map((call) => call.url), [LIST_URL, "https://mail.fixture.test/read/old", LIST_URL, "https://mail.fixture.test/read/new"]);
    for (const call of [calls[0], calls[2]]) {
      assert.equal(call.method, method);
      assert.equal(call.body || "", method === "POST" ? "mailbox=fixture" : "");
    }
    for (const context of contexts) {
      assert.equal(Object.isFrozen(context), true);
      assert.equal(context.detailUrl, DETAIL_URL);
      assert.equal(context.messagesPath, MESSAGES_PATH);
    }
  });
}

test("个人账号地址可复用正文规则，固定地址不匹配时不传递规则或请求头", async (t) => {
  for (const configuredUrl of [null, "https://other.fixture.test/inbox"]) {
    const contexts = [];
    const mail = createMailAutomation({
      submitCode: async () => assert.fail("基线阶段不提交"),
      fetchForRequest: (context) => {
        contexts.push(context);
        return async () => json({ code: "123456" });
      },
    });
    t.after(() => mail.close());
    const job = {
      mailApiUrl: LIST_URL,
      mailSeenCandidateKeys: new Set(), logs: "",
      mailIntegration: { source: "personal", config: {
        method: "GET", url: configuredUrl,
        headers: { authorization: "Bearer FIXTURE" },
        detailUrl: DETAIL_URL, messagesPath: MESSAGES_PATH,
      } },
    };
    await mail.baseline(job);
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].url, LIST_URL);
    if (configuredUrl) {
      assert.deepEqual(contexts[0].headers, {});
      assert.equal(contexts[0].detailUrl, undefined);
      assert.equal(contexts[0].messagesPath, undefined);
    } else {
      assert.equal(contexts[0].detailUrl, DETAIL_URL);
      assert.equal(contexts[0].messagesPath, MESSAGES_PATH);
    }
  }
});
