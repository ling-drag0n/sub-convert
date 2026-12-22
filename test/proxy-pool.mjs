import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_PROXY_POOL_SIZE,
  normalizeProxyPoolText,
  parseProxyPool,
  proxyHasSid,
  proxyLabel,
} from "../shared/proxy-pool.mjs";
import {
  createProxyPoolAllocator,
  materializeProxy,
  proxySupportsSessionRotation,
  rotateProxySession,
} from "../src/proxy-pool.mjs";

test("代理池支持四种输入格式并规范化去重", () => {
  const pool = parseProxyPool([
    "http://user:pass@proxy.example:8080",
    "proxy.example:8080:user:pass",
    "user:pass@proxy.example:8080",
    "socks5h://user:pass@proxy.example:1080",
    "socks5h://user:pass@PROXY.example:1080/",
    "https://proxy.example:8443",
    "",
    "  ",
  ]);

  assert.deepEqual(pool, [
    "http://user:pass@proxy.example:8080/",
    "socks5h://user:pass@proxy.example:1080",
    "https://proxy.example:8443/",
  ]);
  assert.equal(normalizeProxyPoolText(pool), pool.join("\n"));
  assert.equal(proxyLabel(pool[0]), "http://proxy.example:8080");
});

test("代理池保留凭据特殊字符和 SID 占位符", () => {
  const encoded = parseProxyPool("http://u%40ser:p%3A%2F%3F@proxy.example:8080");
  assert.equal(encoded[0], "http://u%40ser:p%3A%2F%3F@proxy.example:8080/");

  const template = parseProxyPool("socks5h://user:{SID}@proxy.example:1080")[0];
  assert.equal(template, "socks5h://user:{sid}@proxy.example:1080");
  assert.equal(proxyHasSid(template), true);

  const materialized = new URL(materializeProxy(template, "attempt-a"));
  const password = decodeURIComponent(materialized.password);
  assert.match(password, /^[a-f0-9]{16}$/);
  assert.equal(proxyHasSid(materialized.toString()), false);
  const rawPassword = "pa@ss:#/?%word";
  const shorthand = new URL(parseProxyPool(`proxy.example:8080:user:${rawPassword}`)[0]);
  assert.equal(decodeURIComponent(shorthand.password), rawPassword);
});

test("同一 Attempt 的多个 SID 占位符复用同一个 SID", () => {
  const template = "http://{sid}:{sid}@proxy.example:8080";
  const first = new URL(materializeProxy(template, "attempt-a"));
  const second = new URL(materializeProxy(template, "attempt-a"));
  const third = new URL(materializeProxy(template, "attempt-b"));

  assert.equal(decodeURIComponent(first.username), decodeURIComponent(first.password));
  assert.equal(first.toString(), second.toString());
  assert.notEqual(first.toString(), third.toString());
});

test("SID 支持 URL 编码形式", () => {
  const template = parseProxyPool("http://u:%7Bsid%7D@proxy.example:8080")[0];
  assert.equal(proxyHasSid(template), true);
  assert.equal(
    decodeURIComponent(new URL(materializeProxy(template, "attempt-a")).password).length,
    16,
  );
});

test("显式 SID 和 Kookeey 会话格式可识别并按 Attempt 稳定展开", () => {
  const explicit = "socks5h://account-region-JP-sid-oldValue-t-20:password@proxy.example:5000";
  assert.equal(proxySupportsSessionRotation(explicit), true);
  const explicitA = new URL(materializeProxy(explicit, "attempt-a"));
  const explicitB = new URL(materializeProxy(explicit, "attempt-b"));
  assert.match(decodeURIComponent(explicitA.username), /^account-region-JP-sid-[a-f0-9]{8}-t-20$/);
  assert.notEqual(explicitA.toString(), explicitB.toString());

  const kookeey = "socks5h://account-id:proxy-secret-JP-91977332-20m@proxy.example.com:1000";
  assert.equal(proxySupportsSessionRotation(kookeey), true);
  const rotated = new URL(materializeProxy(kookeey, "attempt-a"));
  assert.match(decodeURIComponent(rotated.password), /^proxy-secret-JP-[0-9]{8}-20m$/);
  assert.notEqual(decodeURIComponent(rotated.password), "proxy-secret-JP-91977332-20m");

  const fixed = "socks5h://user:password@proxy.example:5000";
  assert.equal(proxySupportsSessionRotation(fixed), false);
  assert.equal(rotateProxySession(fixed), fixed);
});

test("非法输入返回 400 且错误不泄露代理凭据", () => {
  const secret = "super-secret-password";
  assert.throws(
    () => parseProxyPool(`http://user:${secret}@proxy.example:bad`),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, "INVALID_PROXY_POOL");
      assert.doesNotMatch(error.message, /super-secret-password|proxy\.example/);
      return true;
    },
  );
  assert.throws(() => parseProxyPool("ftp://user:pass@proxy.example:21"), { status: 400 });
  assert.throws(() => parseProxyPool("http://{sid}.proxy.example:8080"), { status: 400 });
  assert.throws(() => parseProxyPool("http://user:{sid}{bad}@proxy.example:8080"), { status: 400 });
  assert.throws(() => parseProxyPool("not-an-address"), { status: 400 });
  assert.throws(() => materializeProxy("one.fixture:8080\ntwo.fixture:8080", "attempt"), TypeError);
});

test("代理池最多允许 200 条不同地址", () => {
  const valid = Array.from(
    { length: MAX_PROXY_POOL_SIZE },
    (_, index) => `proxy-${index}.example:8080`,
  );
  assert.equal(parseProxyPool(valid).length, MAX_PROXY_POOL_SIZE);
  assert.throws(
    () => parseProxyPool([...valid, "proxy-overflow.example:8080"]),
    (error) => error.status === 400 && error.code === "INVALID_PROXY_POOL",
  );
});

test("代理池分配按顺序轮询，单代理始终复用", async () => {
  const allocator = createProxyPoolAllocator();
  const pool = "proxy-a.example:8080\nproxy-b.example:8080\nproxy-c.example:8080";
  const selected = await Promise.all(
    Array.from({ length: 20 }, async () => allocator.select(pool)),
  );
  assert.deepEqual(
    selected.map((value) => new URL(value).hostname),
    Array.from({ length: 20 }, (_, index) => `proxy-${["a", "b", "c"][index % 3]}.example`),
  );

  const single = createProxyPoolAllocator();
  assert.deepEqual(
    Array.from({ length: 20 }, () => single.select("proxy.example:8080")),
    Array.from({ length: 20 }, () => "http://proxy.example:8080/"),
  );
  assert.equal(single.canRotate("proxy.example:8080", "http://proxy.example:8080/"), false);
  assert.equal(single.canRotate("proxy-new.example:8080", "http://proxy.example:8080/"), true);
  assert.equal(single.canRotate("", "http://proxy.example:8080/"), true);
});

test("并发任务从同一代理池均匀分配且不同 Attempt 的 SID 隔离", async () => {
  const allocator = createProxyPoolAllocator();
  const templates = await Promise.all(
    Array.from({ length: 20 }, async () => allocator.select(
      "http://user:{sid}@proxy-a.example:8080\nhttp://user:{sid}@proxy-b.example:8080",
    )),
  );
  const materialized = templates.map((template, index) => materializeProxy(template, `attempt-${index}`));
  assert.equal(new Set(templates.map((value) => new URL(value).hostname)).size, 2);
  assert.equal(new Set(materialized).size, 20);
  assert.equal(
    materializeProxy(templates[0], "attempt-0"),
    materialized[0],
  );
});
