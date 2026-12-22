import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createIntegrationFetch, isPublicAddress } from "../src/console/infrastructure/integration-fetch.mjs";
import { createMailAutomation } from "../src/console/application/mail-automation.mjs";

test("账号 URL 不继承全局邮件秘密请求头", async () => {
  const calls = [];
  const mail = createMailAutomation({
    submitCode() {},
    fetchForRequest: ({ configured }) => async (url, options) => {
      calls.push({ configured, url, headers: Object.fromEntries(options.headers), method: options.method });
      return new Response(JSON.stringify({ messages: [] }));
    },
  });
  const base = {
    scope: "admin:admin",
    mailSeenCandidateKeys: new Set(), logs: "",
    mailIntegration: {
      source: "default", config: {
        method: "GET", url: "https://admin.example.test/inbox",
        headers: { authorization: "fixture-global-secret" },
      },
    },
  };
  await mail.baseline({ ...base, mailApiUrl: "https://custom.example.test/inbox" });
  await mail.baseline({ ...base, mailApiUrl: "https://admin.example.test/inbox" });
  assert.equal(calls[0].configured, false);
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[1].configured, true);
  assert.equal(calls[1].headers.authorization, "fixture-global-secret");
  await mail.close();
});

test("公网收码传输阻止私有 IPv4、IPv6 与解析到内网的域名", async () => {
  for (const ip of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.0.1", "::1", "fd00::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  assert.equal(isPublicAddress("8.8.8.8"), true);
  const fetcher = createIntegrationFetch({ lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
  await assert.rejects(fetcher("http://private.example.test/inbox"), /公网地址/);
  await assert.rejects(fetcher("http://169.254.169.254/latest/meta-data"), /公网地址/);
});

test("固定管理员收码集成支持内网，重定向不能带秘密越过目标", async (t) => {
  let receivedSecret;
  const server = http.createServer((req, res) => {
    receivedSecret = req.headers.authorization;
    if (req.url === "/redirect") { res.writeHead(302, { location: "http://127.0.0.2/next" }); res.end(); return; }
    res.end("fixture mailbox");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const fetcher = createIntegrationFetch({ trustedUrl: `${url}/inbox` });
  assert.equal(await (await fetcher(`${url}/inbox`, { headers: { authorization: "fixture-secret" } })).text(), "fixture mailbox");
  assert.equal(receivedSecret, "fixture-secret");
  await assert.rejects(fetcher(`${url}/redirect`, { headers: { authorization: "fixture-secret" } }), /公网地址/);
  const manual = await fetcher(`${url}/redirect`, { redirect: "manual" });
  assert.equal(manual.status, 302);
  await manual.body.cancel();
  await assert.rejects(fetcher(`${url}/redirect`, { redirect: "error" }), /不接受重定向/);
});
