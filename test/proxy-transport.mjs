import assert from "node:assert/strict";
import test from "node:test";
import { TlsFingerprintTransport } from "../src/tls-transport.mjs";

const TEMPLATE = "http://user-{sid}:pass@proxy.fixture:8080";

test("原生 HTTP 模式拒绝代理配置，不会静默改用直连", async () => {
  const transport = new TlsFingerprintTransport({ enabled: false });
  await assert.rejects(transport.prepareProxy(TEMPLATE, "http://127.0.0.1/"), { code: "PROXY_TRANSPORT_REQUIRED" });
  await transport.close();
});

test("TLS Worker 意外退出后环境终止，不重建空代理 Session", async (t) => {
  const transport = new TlsFingerprintTransport({ profile: "chrome146" });
  t.after(() => transport.close());
  await transport.configure("http://127.0.0.1:1");
  const child = transport.child;
  const exited = new Promise((resolve) => child.once("close", resolve));
  child.kill("SIGTERM");
  await exited;
  assert.equal(transport.closed, true);
  await assert.rejects(transport.request("GET", "http://127.0.0.1:1"), /TLS transport is closed/);
  assert.equal(transport.child, null);
});

test("同一进程重复准备代理保留 SID、Session 与 CookieJar", async () => {
  const { transport, configurations, sessions } = fixture("attempt-one");
  const first = await transport.prepareProxy(TEMPLATE, "https://upstream.fixture/");
  sessions[0].cookies.set("login", "fixture-cookie");
  const second = await transport.prepareProxy(TEMPLATE, "https://upstream.fixture/");
  assert.equal(first, second);
  assert.equal(configurations.length, 1);
  assert.equal(sessions[0].cookies.get("login"), "fixture-cookie");
  await transport.close();
});

test("检查点恢复的相同 Attempt 重建相同 SID，新 Attempt 使用新 SID", async () => {
  const first = fixture("attempt-one");
  const resumed = fixture("attempt-one");
  const rebuilt = fixture("attempt-two");
  try {
    const a = await first.transport.prepareProxy(TEMPLATE, "https://upstream.fixture/");
    const b = await resumed.transport.prepareProxy(TEMPLATE, "https://upstream.fixture/");
    const c = await rebuilt.transport.prepareProxy(TEMPLATE, "https://upstream.fixture/");
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.notEqual(first.sessions[0], resumed.sessions[0]);
    assert.notEqual(first.sessions[0].cookies, resumed.sessions[0].cookies);
  } finally {
    await Promise.all([first.transport.close(), resumed.transport.close(), rebuilt.transport.close()]);
  }
});

test("固定代理连接失败保留连接重试分类，不要求配置 SID", async () => {
  const { transport } = fixture("attempt-one");
  transport.request = async () => { throw new Error("ConnectionError: connection refused"); };
  await assert.rejects(
    transport.prepareProxy("http://proxy.fixture:8080", "https://upstream.fixture/"),
    /PROXY_CONNECTION_RETRY/,
  );
  await transport.close();
});

test("Profile 配置错误不伪装成代理网络错误", async () => {
  const { transport } = fixture("attempt-one");
  transport.send = async () => {
    throw Object.assign(new Error("TLS profile is not supported"), { code: "TLS_PROFILE_UNSUPPORTED" });
  };
  await assert.rejects(
    transport.prepareProxy(TEMPLATE, "https://upstream.fixture/"),
    { code: "TLS_PROFILE_UNSUPPORTED" },
  );
  await transport.close();
});

function fixture(attemptId) {
  const transport = new TlsFingerprintTransport({ attemptId, profile: "chrome146", cloudflareSolver: false });
  const configurations = [];
  const sessions = [];
  transport.send = async (message) => {
    if (message.operation === "configure") {
      configurations.push(message);
      sessions.push({ cookies: new Map() });
      return { profile: "chrome146", identityProfile: "chrome146" };
    }
    assert.equal(message.operation, "request");
    return { status: 200, headers: [], body: "", cookies: [] };
  };
  return { transport, configurations, sessions };
}
