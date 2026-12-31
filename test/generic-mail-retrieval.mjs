import assert from "node:assert/strict";
import test from "node:test";
import { fetchMailboxOtpCandidates, filterMailboxOtpCandidatesByRequestTime } from "../src/mail-otp.mjs";

const FRESH_AT = "2026-12-28T09:11:25Z";
const OLD_AT = "2026-12-28T09:10:00Z";

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestRecord(url, init) {
  return {
    url: String(url),
    method: init.method,
    headers: new Headers(init.headers),
    body: init.body,
  };
}

test("任意域名使用列表路径与正文模板读取最新邮件，邮件 ID 作为 URL 段编码", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates("https://mail-alpha.fixture.test/v2/inbox", {
    request: { messagesPath: "data.items", detailUrl: "/v2/letters/{id}" },
    fetchImpl: async (url, init) => {
      const call = requestRecord(url, init);
      calls.push(call);
      if (call.url === "https://mail-alpha.fixture.test/v2/inbox") {
        return json({ data: { items: [
          { id: "older", subject: "ChatGPT login code", received_at: OLD_AT },
          { id: "new/message", subject: "ChatGPT login code", received_at: FRESH_AT },
        ] } });
      }
      assert.equal(call.url, "https://mail-alpha.fixture.test/v2/letters/new%2Fmessage");
      return json({ body: "Your ChatGPT verification code is 654321" });
    },
  });
  assert.equal(candidates[0]?.code, "654321");
  assert.equal(candidates[0]?.receivedAt, Date.parse(FRESH_AT));
  assert.equal(calls.length, 2, "已经取得最新码时不继续读取旧正文");
});

test("另一域名识别 data 数组并用 cursor 模板读取正文，支持详情 data 包裹", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates("https://mail-beta.fixture.test/mailbox/collect", {
    request: { detailUrl: "/reader/{cursor}/content" },
    fetchImpl: async (url, init) => {
      const call = requestRecord(url, init);
      calls.push(call);
      if (call.url.endsWith("/mailbox/collect")) {
        return json({ data: [
          { cursor: 31, subject: "ChatGPT verification", received_at: OLD_AT },
          { cursor: 32, subject: "ChatGPT verification", received_at: FRESH_AT },
        ] });
      }
      assert.equal(call.url, "https://mail-beta.fixture.test/reader/32/content");
      return json({ data: { body_html: "<main><h1>543210</h1></main>" } });
    },
  });
  assert.equal(candidates[0]?.code, "543210");
  assert.equal(candidates[0]?.receivedAt, Date.parse(FRESH_AT));
  assert.equal(calls.length, 2);
});

test("鉴权 POST 列表与 GET 正文沿用同一请求头，正文请求不重发列表请求体", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates("https://mail-post.fixture.test/search", {
    request: {
      method: "POST",
      headers: { authorization: "Bearer TOKEN", "content-type": "application/json" },
      body: JSON.stringify({ mailbox: "fixture" }),
      detailUrl: "/messages/{message_id}",
    },
    fetchImpl: async (url, init) => {
      const call = requestRecord(url, init);
      calls.push(call);
      if (call.url.endsWith("/search")) {
        assert.equal(call.method, "POST");
        assert.deepEqual(JSON.parse(call.body), { mailbox: "fixture" });
        return json({ messages: [{ message_id: "letter-1", received_at: FRESH_AT }] });
      }
      assert.equal(call.url, "https://mail-post.fixture.test/messages/letter-1");
      assert.equal(call.method, "GET");
      assert.equal(call.body, undefined);
      return json({ text: "OpenAI one-time code: 432109" });
    },
  });
  assert.equal(candidates[0]?.code, "432109");
  for (const call of calls) assert.equal(call.headers.get("authorization"), "Bearer TOKEN");
});

test("列表自带邮件正文时自动解析常见包装，不要求配置正文接口", async (t) => {
  const mail = { id: "inline-mail", received_at: FRESH_AT, body: "Your OpenAI verification code is 321098" };
  const payloads = [
    [mail],
    { messages: [mail] },
    { items: [mail] },
    { results: [mail] },
    { data: { messages: [mail] } },
  ];
  for (const [index, payload] of payloads.entries()) {
    await t.test(`包装 ${index + 1}`, async () => {
      let reads = 0;
      const candidates = await fetchMailboxOtpCandidates("https://mail-inline.fixture.test/inbox", {
        fetchImpl: async () => { reads += 1; return json(payload); },
      });
      assert.equal(candidates[0]?.code, "321098");
      assert.equal(candidates[0]?.receivedAt, Date.parse(FRESH_AT));
      assert.equal(reads, 1);
    });
  }
});

test("列表提供同源正文链接时自动跟进，不按域名猜测接口", async (t) => {
  const links = [
    { detail_url: "/letters/one" },
    { detailUrl: "/letters/one" },
    { url: "https://mail-links.fixture.test/letters/one" },
    { href: "/letters/one" },
    { links: { self: "/letters/one" } },
    { links: { self: { href: "/letters/one" } } },
  ];
  for (const [index, link] of links.entries()) {
    await t.test(`链接字段 ${index + 1}`, async () => {
      const calls = [];
      const candidates = await fetchMailboxOtpCandidates("https://mail-links.fixture.test/inbox", {
        request: { headers: { authorization: "Bearer TOKEN" } },
        fetchImpl: async (url, init) => {
          const call = requestRecord(url, init);
          calls.push(call);
          if (call.url.endsWith("/inbox")) return json({ messages: [{ id: "one", received_at: FRESH_AT, ...link }] });
          assert.equal(call.url, "https://mail-links.fixture.test/letters/one");
          assert.equal(call.headers.get("authorization"), "Bearer TOKEN");
          return json({ content: "OpenAI verification code: 210987" });
        },
      });
      assert.equal(candidates[0]?.code, "210987");
      assert.equal(candidates[0]?.receivedAt, Date.parse(FRESH_AT));
      assert.equal(calls.length, 2);
    });
  }
});

test("正文缺少时间时继承列表时间，同一邮件重复读取得到稳定去重标识", async () => {
  let htmlOnly = false;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/inbox")) return json({ items: [{ id: "stable-id", received_at: FRESH_AT }] });
    return json(htmlOnly ? { html: "<h1>109876</h1>" } : { body: "OpenAI verification code is 109876" });
  };
  const options = { request: { detailUrl: "/content/{id}" }, fetchImpl };
  const first = await fetchMailboxOtpCandidates("https://mail-stable.fixture.test/inbox", options);
  htmlOnly = true;
  const second = await fetchMailboxOtpCandidates("https://mail-stable.fixture.test/inbox", options);
  assert.equal(first[0]?.code, "109876");
  assert.equal(second[0]?.code, "109876");
  assert.equal(first[0]?.key, second[0]?.key);
  assert.equal(second[0]?.receivedAt, Date.parse(FRESH_AT));
  assert.deepEqual(filterMailboxOtpCandidatesByRequestTime(second, Date.parse(FRESH_AT) + 1), []);
});

test("摘要中的六位邮件 ID 仅用于详情定位，不能作为验证码直接返回", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates("https://mail-numeric-id.fixture.test/inbox", {
    request: { detailUrl: "/content/{id}" },
    fetchImpl: async (url, init) => {
      const call = requestRecord(url, init);
      calls.push(call);
      if (call.url.endsWith("/inbox")) return json({ messages: [{ id: "987654", received_at: FRESH_AT }] });
      assert.equal(call.url, "https://mail-numeric-id.fixture.test/content/987654");
      return json({ body: "OpenAI verification code is 456123" });
    },
  });
  assert.equal(candidates[0]?.code, "456123");
  assert.equal(candidates.some((candidate) => candidate.code === "987654"), false);
  assert.equal(calls.length, 2);
});

test("空列表继续等待；只有摘要且没有正文规则时给出明确配置错误", async () => {
  const empty = await fetchMailboxOtpCandidates("https://mail-summary.fixture.test/inbox", {
    fetchImpl: async () => json({ messages: [] }),
  });
  assert.deepEqual(empty, []);
  let reads = 0;
  await assert.rejects(fetchMailboxOtpCandidates("https://mail-summary.fixture.test/inbox", {
    fetchImpl: async () => {
      reads += 1;
      return json({ messages: [{ id: "one", subject: "ChatGPT login code", received_at: FRESH_AT }] });
    },
  }), /正文|detail/i);
  assert.equal(reads, 1, "缺少正文规则时不得盲猜接口路径");
});

test("跨源正文链接或模板不会收到列表的 Bearer 凭据", async (t) => {
  for (const template of [true, false]) {
    await t.test(template ? "显式模板" : "响应链接", async () => {
      const calls = [];
      await assert.rejects(fetchMailboxOtpCandidates("https://mail-origin.fixture.test/inbox", {
        request: {
          headers: { authorization: "Bearer TOKEN" },
          ...(template ? { detailUrl: "https://other-origin.fixture.test/mail/{id}" } : {}),
        },
        fetchImpl: async (url, init) => {
          const call = requestRecord(url, init);
          calls.push(call);
          assert.equal(new URL(call.url).origin, "https://mail-origin.fixture.test");
          return json({ messages: [{
            id: "one", received_at: FRESH_AT,
            ...(template ? {} : { detail_url: "https://other-origin.fixture.test/mail/one" }),
          }] });
        },
      }), /同源|跨|来源|origin/i);
      assert.ok(calls.length <= 1);
    });
  }
});

test("原有直接取码的 JSON、纯文本和 HTML 响应继续使用单次请求", async (t) => {
  for (const raw of [
    JSON.stringify({ data: { code: "234567" } }),
    "234567",
    "验证码：234567",
    "<html><h1>234567</h1></html>",
  ]) {
    await t.test(raw.slice(0, 30), async () => {
      let reads = 0;
      const candidates = await fetchMailboxOtpCandidates("https://mail-direct.fixture.test/code", {
        fetchImpl: async () => { reads += 1; return new Response(raw); },
      });
      assert.equal(candidates[0]?.code, "234567");
      assert.equal(reads, 1);
    });
  }
});

test("常见对象正文链接可自动读取，收件时间优先于更新时间", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates("https://mail-object-link.fixture.test/inbox", {
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/inbox")) return json({ messages: [
        { id: "old", updated_at: "2026-12-28T12:00:00Z", received_at: OLD_AT, links: { self: { url: "/mail/old" } } },
        { id: "fresh", updated_at: OLD_AT, received_at: FRESH_AT, links: { self: { url: "/mail/fresh" } } },
      ] });
      assert.equal(String(url), "https://mail-object-link.fixture.test/mail/fresh");
      return json({ body: "OpenAI verification code: 654321" });
    },
  });
  assert.equal(candidates[0]?.code, "654321");
  assert.equal(candidates[0]?.receivedAt, Date.parse(FRESH_AT));
  assert.equal(calls.length, 2);
});

test("单封邮件已删除时继续下一封，全部删除则保留具体 HTTP 错误", async () => {
  let allDeleted = false;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/inbox")) return json({ messages: [
      { id: "deleted", received_at: FRESH_AT },
      { id: "available", received_at: OLD_AT },
    ] });
    if (String(url).endsWith("/deleted") || allDeleted) return json({ error: "message deleted" }, 404);
    return json({ body: "Your verification code: 654321" });
  };
  const options = { request: { detailUrl: "/mail/{id}" }, fetchImpl };
  const candidates = await fetchMailboxOtpCandidates("https://mail-deleted.fixture.test/inbox", options);
  assert.equal(candidates[0]?.code, "654321");
  allDeleted = true;
  await assert.rejects(fetchMailboxOtpCandidates("https://mail-deleted.fixture.test/inbox", options),
    (error) => error.httpStatus === 404 && /404/.test(error.message));
});

test("正文更新与嵌套数据不会把旧邮件收件时间改成本次新邮件", async () => {
  const candidates = await fetchMailboxOtpCandidates("https://mail-time.fixture.test/inbox", {
    request: { detailUrl: "/mail/{id}" },
    fetchImpl: async (url) => String(url).endsWith("/inbox")
      ? json({ messages: [{ id: "old", received_at: OLD_AT }] })
      : json({ updated_at: "2026-12-28T12:00:00Z", data: { updated_at: "2026-12-28T13:00:00Z", body: "Your code: 654321" } }),
  });
  assert.equal(candidates[0]?.receivedAt, Date.parse(OLD_AT));
  assert.deepEqual(filterMailboxOtpCandidatesByRequestTime(candidates, Date.parse(FRESH_AT)), []);
});

test("单封摘要缺少正文链接不阻止后面的有效邮件", async () => {
  const candidates = await fetchMailboxOtpCandidates("https://mail-mixed.fixture.test/inbox", {
    fetchImpl: async (url) => String(url).endsWith("/inbox")
      ? json({ messages: [
        { id: "invitation", subject: "Invitation", received_at: FRESH_AT },
        { id: "code", received_at: OLD_AT, detail_url: "/mail/code" },
      ] })
      : json({ body: "OpenAI verification code: 654321" }),
  });
  assert.equal(candidates[0]?.code, "654321");
});

test("ICMail 链接使用自定义正文规则时仍保留预设鉴权和列表映射", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates("https://icmail.jipwo.com/v1/code?token=TOKEN", {
    request: { detailUrl: "/reader/{cursor}", messagesPath: "data.messages" },
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer TOKEN");
      if (String(url).endsWith("/v1/inbox/messages")) return json({ data: { messages: [{ cursor: 13, received_at: FRESH_AT }] } });
      assert.equal(String(url), "https://icmail.jipwo.com/reader/13");
      return json({ body: "Your code: 654321" });
    },
  });
  assert.equal(candidates[0]?.code, "654321");
  assert.equal(calls.length, 2);
});
