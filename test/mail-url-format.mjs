import assert from "node:assert/strict";
import test from "node:test";
import {
  extractMailboxOtpCandidates,
  fetchMailboxOtpCandidates,
  filterMailboxOtpCandidatesByRequestTime,
  validateMailApiUrl,
} from "../src/mail-otp.mjs";

const FIXTURE_URL = "https://mail.fixture.test/v1/code?token=TOKEN";
const ICMAIL_URL = "https://icmail.jipwo.com/v1/code?token=TOKEN";
const ICMAIL_MESSAGES = "https://icmail.jipwo.com/v1/inbox/messages";
const NEW_RECEIVED_AT = "2026-12-28T09:11:25Z";
const OLD_RECEIVED_AT = "2026-12-28T09:10:00Z";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mailSummary(cursor, receivedAt = NEW_RECEIVED_AT) {
  return {
    cursor,
    received_at: receivedAt,
    subject: "Your temporary ChatGPT login code",
  };
}

function mailDetail(cursor, code = "844903", receivedAt = NEW_RECEIVED_AT) {
  return {
    ...mailSummary(cursor, receivedAt),
    body: `Your temporary ChatGPT login code is ${code}.`,
    body_html: `<h1>${code}</h1>`,
    body_status: "available",
    truncated: false,
  };
}

function captureRequest(calls, url, init) {
  const call = {
    url: String(url),
    method: init.method,
    headers: new Headers(init.headers),
    redirect: init.redirect,
    cache: init.cache,
    body: init.body,
  };
  calls.push(call);
  return call;
}

test("带 query token 的 /v1/code 收件箱地址按 GET 原样请求并提取验证码", async () => {
  let seen;
  const candidates = await fetchMailboxOtpCandidates(FIXTURE_URL, {
    fetchImpl: async (url, init) => {
      seen = { url: String(url), method: init.method, body: init.body || "" };
      return new Response(JSON.stringify({ code: "654321" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  assert.equal(seen.url, FIXTURE_URL);
  assert.equal(seen.method, "GET");
  assert.equal(seen.body, "");
  assert.equal(candidates[0]?.code, "654321");
});

test("/v1/code 常见响应包装都能提取六位验证码", () => {
  const fixtures = [
    JSON.stringify({ code: "123456" }),
    JSON.stringify({ data: { code: "234567" } }),
    JSON.stringify([{ verification_code: "345678" }]),
    "验证码：456789",
    JSON.stringify("567890"),
    "678901",
  ];

  for (const [index, raw] of fixtures.entries()) {
    const candidates = extractMailboxOtpCandidates(raw);
    assert.ok(
      candidates.some((candidate) => /^\d{6}$/.test(candidate.code)),
      `fixture ${index + 1} 未提取验证码`,
    );
  }
});

test("收件箱地址只接受 HTTP/HTTPS，token query 不改变地址校验", () => {
  assert.equal(validateMailApiUrl(FIXTURE_URL), true);
  assert.equal(validateMailApiUrl("https://mail.fixture.test/v1/code"), true);
  assert.equal(validateMailApiUrl("ftp://mail.fixture.test/v1/code?token=TOKEN"), false);
  assert.equal(validateMailApiUrl("not-a-url"), false);
});

test("ICMail 使用消息列表与最新正文取码，跳过旧的 /v1/code 聚合结果", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url, init) => {
      const call = captureRequest(calls, url, init);
      if (call.url === ICMAIL_URL) {
        return jsonResponse({ code: "111111", cursor: 5 });
      }
      if (call.url === ICMAIL_MESSAGES) {
        return jsonResponse({
          messages: [mailSummary(13), mailSummary(12, OLD_RECEIVED_AT)],
          next_before: 12,
        });
      }
      if (call.url === `${ICMAIL_MESSAGES}/13`) return jsonResponse(mailDetail(13));
      if (call.url === `${ICMAIL_MESSAGES}/12`) {
        return jsonResponse({ ...mailSummary(12, OLD_RECEIVED_AT), body_status: "pending", body: "", body_html: "" });
      }
      assert.fail(`不应请求 ${call.url}`);
    },
  });

  assert.deepEqual(calls.map((call) => call.url), [
    ICMAIL_MESSAGES,
    `${ICMAIL_MESSAGES}/13`,
  ]);
  for (const call of calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.headers.get("authorization"), "Bearer TOKEN");
    assert.equal(call.headers.get("x-icmail-view"), "pickup");
    assert.match(call.headers.get("cache-control") || "", /no-cache|no-store/);
    assert.equal(call.headers.get("pragma"), "no-cache");
    assert.equal(call.cache, "no-store");
    assert.equal(call.redirect, "error");
    assert.equal(call.body, undefined);
    assert.equal(new URL(call.url).searchParams.has("token"), false);
  }
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.code, "844903");
  assert.equal(candidates[0]?.receivedAt, Date.parse(NEW_RECEIVED_AT));
  assert.deepEqual(
    filterMailboxOtpCandidatesByRequestTime(candidates, Date.parse("2026-12-28T09:11:26Z")),
    [],
    "旧邮件时间必须可用于本次授权的请求时间过滤",
  );
});

test("ICMail 列表不依赖返回顺序，received_at 比 cursor 更早决定最新消息", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url, init) => {
      const call = captureRequest(calls, url, init);
      if (call.url === ICMAIL_MESSAGES) {
        return jsonResponse({ messages: [mailSummary(13, OLD_RECEIVED_AT), mailSummary(12)] });
      }
      if (call.url === `${ICMAIL_MESSAGES}/12`) return jsonResponse(mailDetail(12));
      if (call.url === `${ICMAIL_MESSAGES}/13`) {
        return jsonResponse({ ...mailSummary(13, OLD_RECEIVED_AT), body_status: "pending", body: "", body_html: "" });
      }
      assert.fail(`应先读取 received_at 最新的消息，实际请求 ${call.url}`);
    },
  });

  assert.deepEqual(calls.map((call) => call.url), [
    ICMAIL_MESSAGES,
    `${ICMAIL_MESSAGES}/12`,
  ]);
  assert.equal(candidates[0]?.code, "844903");
});

test("ICMail 相同 received_at 按 cursor 降序读取最新正文", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url, init) => {
      const call = captureRequest(calls, url, init);
      if (call.url === ICMAIL_MESSAGES) {
        return jsonResponse({ messages: [mailSummary(12), mailSummary(13)] });
      }
      if (call.url === `${ICMAIL_MESSAGES}/13`) return jsonResponse(mailDetail(13));
      if (call.url === `${ICMAIL_MESSAGES}/12`) {
        return jsonResponse({ ...mailSummary(12), body_status: "pending", body: "", body_html: "" });
      }
      assert.fail(`应先读取 cursor 最大的消息，实际请求 ${call.url}`);
    },
  });

  assert.deepEqual(calls.map((call) => call.url), [
    ICMAIL_MESSAGES,
    `${ICMAIL_MESSAGES}/13`,
  ]);
  assert.equal(candidates[0]?.code, "844903");
});

test("ICMail 详情未重复 received_at 时沿用列表时间", async () => {
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url) => {
      if (String(url) === ICMAIL_MESSAGES) return jsonResponse({ messages: [mailSummary(13)] });
      const detail = mailDetail(13);
      delete detail.received_at;
      return jsonResponse(detail);
    },
  });

  assert.equal(candidates[0]?.code, "844903");
  assert.equal(candidates[0]?.receivedAt, Date.parse(NEW_RECEIVED_AT));
});

test("ICMail 新邮件无主题时仍按时间优先读取，跳过最新邀请邮件", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url, init) => {
      const call = captureRequest(calls, url, init);
      if (call.url === ICMAIL_MESSAGES) {
        return jsonResponse({ messages: [
          { ...mailSummary(14, "2026-12-28T09:12:00Z"), subject: "Invitation to ChatGPT Business" },
          { ...mailSummary(13), subject: "" },
          mailSummary(12, OLD_RECEIVED_AT),
        ] });
      }
      if (call.url === `${ICMAIL_MESSAGES}/13`) return jsonResponse(mailDetail(13));
      if (call.url === `${ICMAIL_MESSAGES}/12`) {
        return jsonResponse({ ...mailSummary(12, OLD_RECEIVED_AT), body_status: "pending", body: "", body_html: "" });
      }
      assert.fail(`邀请邮件或未知邮件不应请求正文：${call.url}`);
    },
  });
  assert.equal(candidates[0]?.code, "844903");
  assert.deepEqual(calls.map((call) => call.url), [
    ICMAIL_MESSAGES,
    `${ICMAIL_MESSAGES}/13`,
  ]);
});

test("ICMail OpenAI code 主题和只有 HTML 的正文均可取码，同一 cursor 标识稳定", async () => {
  let htmlOnly = false;
  const fetchImpl = async (url) => {
    if (String(url) === ICMAIL_MESSAGES) {
      return jsonResponse({ messages: [{ ...mailSummary(13), subject: "Your OpenAI code is 844903" }] });
    }
    const detail = mailDetail(13);
    return jsonResponse(htmlOnly ? { ...detail, body: "", body_html: "<h1>844903</h1>" } : detail);
  };
  const first = await fetchMailboxOtpCandidates(ICMAIL_URL, { fetchImpl });
  htmlOnly = true;
  const second = await fetchMailboxOtpCandidates(ICMAIL_URL, { fetchImpl });
  assert.equal(first[0]?.code, "844903");
  assert.equal(second[0]?.code, "844903");
  assert.equal(first[0]?.key, second[0]?.key);
});

test("ICMail 网络错误中的 Bearer token 被清洗，并保留原网络错误类型", async () => {
  await assert.rejects(fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async () => {
      throw Object.assign(new Error("connection rejected Bearer TOKEN"), { code: "ECONNRESET" });
    },
  }), (error) => {
    assert.equal(error.message.includes("TOKEN"), false);
    assert.equal(error.code, "ECONNRESET");
    assert.match(error.message, /connection rejected/);
    return true;
  });
});

test("ICMail 正文等待超时会中断请求并显示收码请求超时", { timeout: 5_000 }, async () => {
  const calls = [];
  await assert.rejects(fetchMailboxOtpCandidates(ICMAIL_URL, {
    timeoutMs: 30,
    fetchImpl: async (url, init) => {
      const call = captureRequest(calls, url, init);
      if (call.url === ICMAIL_MESSAGES) return jsonResponse({ messages: [mailSummary(13)] });
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    },
  }), /收码接口请求超时/);
  assert.deepEqual(calls.map((call) => call.url), [ICMAIL_MESSAGES, `${ICMAIL_MESSAGES}/13`]);
});

test("ICMail 空收件箱返回空候选，留给自动收码下一轮继续探测", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url, init) => {
      captureRequest(calls, url, init);
      return jsonResponse({ messages: [], next_before: null });
    },
  });

  assert.deepEqual(candidates, []);
  assert.deepEqual(calls.map((call) => call.url), [ICMAIL_MESSAGES]);
});

test("ICMail 正文尚未可用时返回空候选，不读取旧聚合验证码", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url, init) => {
      const call = captureRequest(calls, url, init);
      if (call.url === ICMAIL_MESSAGES) return jsonResponse({ messages: [mailSummary(13)] });
      if (call.url === `${ICMAIL_MESSAGES}/13`) {
        return jsonResponse({ ...mailSummary(13), body: "", body_html: "", body_status: "pending" });
      }
      assert.fail("正文尚未就绪时不应回退旧 /v1/code");
    },
  });

  assert.deepEqual(candidates, []);
  assert.deepEqual(calls.map((call) => call.url), [ICMAIL_MESSAGES, `${ICMAIL_MESSAGES}/13`]);
});

test("ICMail 最新正文尚未可用时继续检查下一封登录邮件", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url, init) => {
      const call = captureRequest(calls, url, init);
      if (call.url === ICMAIL_MESSAGES) {
        return jsonResponse({ messages: [mailSummary(12, OLD_RECEIVED_AT), mailSummary(13)] });
      }
      if (call.url === `${ICMAIL_MESSAGES}/13`) {
        return jsonResponse({ ...mailSummary(13), body_status: "pending", body: "", body_html: "" });
      }
      if (call.url === `${ICMAIL_MESSAGES}/12`) return jsonResponse(mailDetail(12, "654321", OLD_RECEIVED_AT));
      assert.fail(`不应请求 ${call.url}`);
    },
  });

  assert.deepEqual(calls.map((call) => call.url), [ICMAIL_MESSAGES, `${ICMAIL_MESSAGES}/13`, `${ICMAIL_MESSAGES}/12`]);
  assert.equal(candidates[0]?.code, "654321");
  assert.equal(candidates[0]?.receivedAt, Date.parse(OLD_RECEIVED_AT));
});

test("ICMail 已取得最新验证码后立即返回，旧正文的错误不阻塞本次取码", async () => {
  const calls = [];
  const candidates = await fetchMailboxOtpCandidates(ICMAIL_URL, {
    fetchImpl: async (url, init) => {
      const call = captureRequest(calls, url, init);
      if (call.url === ICMAIL_MESSAGES) {
        return jsonResponse({ messages: [mailSummary(13), mailSummary(12, OLD_RECEIVED_AT)] });
      }
      if (call.url === `${ICMAIL_MESSAGES}/13`) return jsonResponse(mailDetail(13, "844903", NEW_RECEIVED_AT));
      if (call.url === `${ICMAIL_MESSAGES}/12`) throw new Error("旧正文读取失败");
      assert.fail(`不应请求 ${call.url}`);
    },
  });

  assert.deepEqual(calls.map((call) => call.url), [
    ICMAIL_MESSAGES,
    `${ICMAIL_MESSAGES}/13`,
  ]);
  assert.deepEqual(candidates.map((candidate) => candidate.code), ["844903"]);
  assert.equal(candidates[0]?.receivedAt, Date.parse(NEW_RECEIVED_AT));
});

test("ICMail 列表或正文请求失败会明确报错，不回退可返回旧码的接口", async (t) => {
  for (const failedAt of ["list", "detail"]) {
    await t.test(failedAt, async () => {
      const calls = [];
      await assert.rejects(fetchMailboxOtpCandidates(ICMAIL_URL, {
        fetchImpl: async (url, init) => {
          const call = captureRequest(calls, url, init);
          assert.notEqual(call.url, ICMAIL_URL, "错误处理不得请求旧聚合接口");
          if (call.url === ICMAIL_MESSAGES && failedAt === "detail") {
            return jsonResponse({ messages: [mailSummary(13)] });
          }
          return jsonResponse({ error: "fixture-error" }, failedAt === "list" ? 401 : 502);
        },
      }), /401|502/);
      assert.deepEqual(calls.map((call) => call.url), failedAt === "list"
        ? [ICMAIL_MESSAGES]
        : [ICMAIL_MESSAGES, `${ICMAIL_MESSAGES}/13`]);
    });
  }
});

test("ICMail 专用读取只命中精确域名和路径，通用 GET 与 POST 保持原契约", async (t) => {
  const fixtures = [
    { url: FIXTURE_URL, method: "GET" },
    { url: "https://icloud-api.top/s/FIXTURE_TOKEN_1234567890/fixture@example.test", method: "GET" },
    { url: "https://icmail.jipwo.com.fixture.test/v1/code?token=TOKEN", method: "GET" },
    { url: "https://icmail.jipwo.com/v1/other?token=TOKEN", method: "GET" },
    { url: ICMAIL_URL, method: "POST", body: "account=fixture" },
  ];
  for (const fixture of fixtures) {
    await t.test(`${fixture.method} ${new URL(fixture.url).hostname}${new URL(fixture.url).pathname}`, async () => {
      const calls = [];
      const candidates = await fetchMailboxOtpCandidates(fixture.url, {
        request: { method: fixture.method, body: fixture.body },
        fetchImpl: async (url, init) => {
          captureRequest(calls, url, init);
          return jsonResponse({ data: { code: "654321" } });
        },
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, fixture.url);
      assert.equal(calls[0].method, fixture.method);
      assert.equal(calls[0].body, fixture.body);
      assert.equal(calls[0].headers.get("authorization"), null);
      assert.equal(candidates[0]?.code, "654321");
    });
  }
});
