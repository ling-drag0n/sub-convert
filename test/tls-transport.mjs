import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";

import {
  browserIdentityForTlsProfile,
  DirectTlsProfileCatalog,
  proxySupportsSessionRotation,
  rotateProxySession,
  TlsFingerprintTransport,
} from "../src/tls-transport.mjs";

const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  res.setHeader("content-type", "application/json");
  res.setHeader("set-cookie", ["transport_a=1; Max-Age=3600; Path=/", "transport_b=2; Path=/"]);
  if (req.url === "/sentinel") {
    res.end(JSON.stringify({ token: "test-sentinel", proofofwork: { required: false }, turnstile: { required: false } }));
    return;
  }
  if (req.url === "/identity") {
    res.end(JSON.stringify({ headers: req.headers }));
    return;
  }
  res.end(JSON.stringify({ method: req.method, body }));
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const transport = new TlsFingerprintTransport({ enabled: true, profile: "chrome146" });

try {
  const getResponse = await transport.request("GET", `http://127.0.0.1:${address.port}/get`);
  assert.equal(getResponse.status, 200);
  assert.deepEqual(JSON.parse(await getResponse.text()), { method: "GET", body: "" });
  assert.deepEqual(await getResponse.json(), { method: "GET", body: "" });
  assert.equal(getResponse.headers.rawSetCookie.length, 2);
  assert.deepEqual(
    getResponse.headers.transportCookies
      .filter((cookie) => cookie.domain === "127.0.0.1")
      .map((cookie) => cookie.name)
      .sort(),
    ["transport_a", "transport_b"],
  );
  const expiringCookie = getResponse.headers.transportCookies.find((cookie) => cookie.name === "transport_a");
  assert.ok(expiringCookie.expires > Date.now() + 3_000_000, "cookie expiry should use Unix milliseconds");

  const unsupportedTransport = new TlsFingerprintTransport({ enabled: true, profile: "chrome999" });
  await assert.rejects(
    unsupportedTransport.request("GET", `http://127.0.0.1:${address.port}/unsupported`),
    (error) => error.code === "TLS_PROFILE_UNSUPPORTED",
  );
  await unsupportedTransport.close();
  await testStrictProfileConfiguration();
  testCloudflareWorkerSessionReuse();
  testCloudflareClearanceScope();
  testSentinelWorkerSessionReuse();
  testBrowserIdentity();
  await testSharedDirectProfileCatalog();

  const autoProfileTransport = new TlsFingerprintTransport({ enabled: true, profile: "auto" });
  await assert.rejects(
    autoProfileTransport.prepareProxy(null, "https://chatgpt.com/"),
    (error) => error.code === "TLS_PROFILE_REQUIRED",
  );
  await autoProfileTransport.close();

  const profileListTransport = new TlsFingerprintTransport({ enabled: true, profile: "chrome142" });
  profileListTransport.send = async (message) => {
    assert.equal(message.operation, "list_profiles");
    return {
      profiles: [
        "chrome146",
        "chrome145_android",
        "chrome142",
        "firefox135",
        "safari15_3",
        "safari153",
        "chrome",
      ],
    };
  };
  assert.deepEqual(
    await profileListTransport.listSupportedProfiles(),
    ["chrome146", "chrome145_android", "chrome142", "safari153", "firefox135"],
  );
  await profileListTransport.close();

  const identityTransport = new TlsFingerprintTransport({ enabled: true, profile: "chrome142" });
  const identityResponse = await identityTransport.request("GET", `http://127.0.0.1:${address.port}/identity`);
  const identityHeaders = (await identityResponse.json()).headers;
  assert.match(identityHeaders["user-agent"], /Chrome\/142\.0\.0\.0/);
  assert.equal(identityHeaders["sec-ch-ua-platform"], '"macOS"');
  assert.match(identityHeaders["sec-ch-ua"], /"Chromium";v="142"/);
  await identityTransport.close();

  const safariTransport = new TlsFingerprintTransport({ enabled: true, profile: "safari153" });
  const safariResponse = await safariTransport.request("GET", `http://127.0.0.1:${address.port}/identity`);
  const safariHeaders = (await safariResponse.json()).headers;
  assert.match(safariHeaders["user-agent"], /Version\/15\.3 Safari\/605\.1\.15/);
  assert.equal(safariHeaders["sec-ch-ua"], undefined);
  assert.equal(safariHeaders["sec-ch-ua-mobile"], undefined);
  assert.equal(safariHeaders["sec-ch-ua-platform"], undefined);
  await safariTransport.close();

  const postResponse = await transport.request("POST", `http://127.0.0.1:${address.port}/post`, {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ value: "ok" }),
  });
  assert.deepEqual(JSON.parse(await postResponse.text()), { method: "POST", body: "value=ok" });

  await testDynamicSentinelTransportMessage();

  const original = "socks5h://account-region-JP-sid-oldValue-t-20:password@proxy.example:5000";
  const rotated = new URL(rotateProxySession(original));
  assert.match(decodeURIComponent(rotated.username), /^account-region-JP-sid-[A-Za-z0-9]{8}-t-20$/);
  assert.notEqual(decodeURIComponent(rotated.username), "account-region-JP-sid-oldValue-t-20");
  assert.equal(rotated.password, "password");
  const rotatedSessions = new Set(Array.from({ length: 10 }, () => (
    decodeURIComponent(new URL(rotateProxySession(original)).username)
  )));
  assert.equal(rotatedSessions.size, 10);

  const kookeey = "socks5h://account-id:proxy-secret-JP-91977332-20m@proxy.example.com:1000";
  assert.equal(proxySupportsSessionRotation(kookeey), true);
  const rotatedKookeey = new URL(rotateProxySession(kookeey));
  assert.match(decodeURIComponent(rotatedKookeey.password), /^proxy-secret-JP-[0-9]{8}-20m$/);
  assert.notEqual(decodeURIComponent(rotatedKookeey.password), "proxy-secret-JP-91977332-20m");

  const fixed = "socks5h://user:password@proxy.example:5000";
  assert.equal(proxySupportsSessionRotation(fixed), false);
  assert.equal(rotateProxySession(fixed), fixed);

  const sameProxyRetry = new TlsFingerprintTransport({
    enabled: true,
    profile: "chrome146",
    sameProxyRiskRetries: 3,
    sameProxyRiskRetryDelayMs: 0,
  });
  const riskResult = {
    status: 409,
    headers: [["content-type", "application/json"], ["cf-mitigated", "challenge"]],
    body: Buffer.from('{"error":"managed challenge"}').toString("base64"),
    cookies: [],
  };
  let sameProxyRequests = 0;
  sameProxyRetry.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    sameProxyRequests += 1;
    if (sameProxyRequests <= 3) return riskResult;
    return {
      status: 200,
      headers: [["content-type", "application/json"]],
      body: Buffer.from('{"ok":true}').toString("base64"),
      cookies: [],
    };
  };
  await sameProxyRetry.configure(fixed);
  const recoveredResponse = await sameProxyRetry.request("GET", "https://chatgpt.com/test", {
    retryRiskControl: true,
  });
  assert.equal(recoveredResponse.status, 200);
  assert.equal(sameProxyRequests, 4, "the initial request plus three same-proxy retries should be allowed");

  const exhaustedRetry = new TlsFingerprintTransport({
    enabled: true,
    profile: "chrome146",
    sameProxyRiskRetries: 3,
    sameProxyRiskRetryDelayMs: 0,
  });
  let exhaustedRequests = 0;
  exhaustedRetry.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    exhaustedRequests += 1;
    return riskResult;
  };
  await exhaustedRetry.configure(fixed);
  await assert.rejects(
    exhaustedRetry.request("POST", "https://auth.openai.com/api/accounts/add-phone/send", {
      retryRiskControl: true,
    }),
    (error) => error.code === "security_challenge_required"
      && /PROXY_RISK_CONTROL.*after 3 same-proxy retries/.test(error.message),
  );
  assert.equal(exhaustedRequests, 4);

  const ordinaryBadRequest = new TlsFingerprintTransport({
    enabled: true,
    profile: "chrome146",
    sameProxyRiskRetries: 3,
    sameProxyRiskRetryDelayMs: 0,
  });
  let ordinaryBadRequestCount = 0;
  ordinaryBadRequest.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    ordinaryBadRequestCount += 1;
    return {
      status: 400,
      headers: [["content-type", "application/json"]],
      body: Buffer.from('{"error":{"message":"phone number unavailable"}}').toString("base64"),
      cookies: [],
    };
  };
  await ordinaryBadRequest.configure(fixed);
  const badRequestResponse = await ordinaryBadRequest.request(
    "POST",
    "https://auth.openai.com/api/accounts/add-phone/send",
    { retryRiskControl: true },
  );
  assert.equal(badRequestResponse.status, 400);
  assert.equal(ordinaryBadRequestCount, 1, "ordinary JSON 400 responses must not be retried as proxy risk control");

  const normalEmailPage = new TlsFingerprintTransport({
    enabled: true,
    profile: "chrome146",
    sameProxyRiskRetries: 3,
    sameProxyRiskRetryDelayMs: 0,
  });
  let normalEmailPageRequests = 0;
  normalEmailPage.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    normalEmailPageRequests += 1;
    return {
      status: 200,
      headers: [["content-type", "text/html"], ["cf-mitigated", "challenge"]],
      body: Buffer.from(
        '<html><title>Check your email</title><script src="/cdn-cgi/challenge-platform/asset.js"></script><input name="code"></html>',
      ).toString("base64"),
      cookies: [],
    };
  };
  await normalEmailPage.configure(fixed);
  const normalEmailResponse = await normalEmailPage.request(
    "GET",
    "https://auth.openai.com/email-verification",
    { retryRiskControl: true },
  );
  assert.equal(normalEmailResponse.status, 200);
  assert.equal(normalEmailPageRequests, 1, "a normal email verification page must not trigger CF retries");

  const solvedChallenge = new TlsFingerprintTransport({
    enabled: true,
    profile: "chrome146",
    sameProxyRiskRetries: 3,
    sameProxyRiskRetryDelayMs: 0,
  });
  const supportedChallenge = {
    status: 403,
    headers: [["content-type", "text/html"], ["cf-mitigated", "challenge"]],
    body: Buffer.from("<html><script>window._cf_chl_opt={};</script><div>Just a moment</div></html>").toString("base64"),
    cookies: [],
  };
  let solvedChallengeRequests = 0;
  let solveOperations = 0;
  solvedChallenge.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    if (message.operation === "solve_cloudflare") {
      solveOperations += 1;
      assert.equal(message.url, "https://chatgpt.com/");
      assert.match(Buffer.from(message.challengeBody, "base64").toString("utf8"), /_cf_chl_opt/);
      assert.match(message.userAgent, /Chrome\/146/);
      assert.equal(message.browserIdentity.platform, "MacIntel");
      assert.equal(message.browserIdentity.locale, "zh-CN");
      assert.equal(message.browserIdentity.languages[0], "zh-CN");
      return { ok: true, status: 200, clearance: true };
    }
    solvedChallengeRequests += 1;
    return solvedChallengeRequests === 1
      ? supportedChallenge
      : {
          status: 200,
          headers: [["content-type", "text/html"]],
          body: Buffer.from("<html>ChatGPT</html>").toString("base64"),
          cookies: [],
        };
  };
  await solvedChallenge.configure(fixed);
  const solvedChallengeResponse = await solvedChallenge.request("GET", "https://chatgpt.com/", {
    retryRiskControl: true,
  });
  assert.equal(solvedChallengeResponse.status, 200);
  assert.equal(solveOperations, 1, "a supported challenge should invoke the solver once");
  assert.equal(solvedChallengeRequests, 2, "successful solving should replay the original request once");

  const challenge400 = new TlsFingerprintTransport({
    enabled: true,
    profile: "chrome146",
    sameProxyRiskRetries: 3,
    sameProxyRiskRetryDelayMs: 0,
  });
  let challenge400Count = 0;
  challenge400.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    challenge400Count += 1;
    return {
      status: 400,
      headers: [["content-type", "text/html"]],
      body: Buffer.from("<html><div id=\"challenge-platform\"></div></html>").toString("base64"),
      cookies: [],
    };
  };
  await challenge400.configure(fixed);
  await assert.rejects(
    challenge400.request("POST", "https://auth.openai.com/api/accounts/add-phone/send", {
      retryRiskControl: true,
    }),
    /PROXY_RISK_CONTROL.*after 3 same-proxy retries/,
  );
  assert.equal(challenge400Count, 4, "a 400 challenge page should use three same-proxy retries");

  const invalidState409 = new TlsFingerprintTransport({
    enabled: true,
    profile: "chrome146",
    sameProxyRiskRetries: 3,
    sameProxyRiskRetryDelayMs: 0,
  });
  let invalidState409Count = 0;
  invalidState409.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    invalidState409Count += 1;
    return {
      status: 409,
      headers: [["content-type", "application/json"]],
      body: Buffer.from('{"error":{"code":"invalid_state"}}').toString("base64"),
      cookies: [],
    };
  };
  await invalidState409.configure(fixed);
  const invalidStateResponse = await invalidState409.request(
    "POST",
    "https://auth.openai.com/api/accounts/add-phone/send",
    { retryRiskControl: true },
  );
  assert.equal(invalidStateResponse.status, 409);
  assert.equal(invalidState409Count, 1, "JSON invalid_state must remain a phone-specific error");

  const requestTimeout = new TlsFingerprintTransport({ enabled: true, profile: "chrome146" });
  let timeoutRequests = 0;
  requestTimeout.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    timeoutRequests += 1;
    throw new Error(
      "Timeout: Failed to perform, curl: (28) Operation timed out after 30002 milliseconds with 63538 bytes received",
    );
  };
  await requestTimeout.configure(fixed);
  await assert.rejects(
    requestTimeout.request("GET", "https://chatgpt.com/", { retryRiskControl: true }),
    /PROXY_CONNECTION_RETRY: GET https:\/\/chatgpt\.com\/ failed:.*curl: \(28\)/,
  );
  assert.equal(timeoutRequests, 1, "a timed-out login request should rotate the proxy instead of retrying it in place");

  const ordinaryRequestFailure = new TlsFingerprintTransport({ enabled: true, profile: "chrome146" });
  ordinaryRequestFailure.send = async (message) => {
    if (message.operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    throw new Error("application payload parsing failed");
  };
  await ordinaryRequestFailure.configure(fixed);
  await assert.rejects(
    ordinaryRequestFailure.request("GET", "https://chatgpt.com/", { retryRiskControl: true }),
    /^Error: application payload parsing failed$/,
  );
  console.log("TLS fingerprint transport tests passed");
} finally {
  await transport.close();
  await new Promise((resolve) => server.close(resolve));
}

async function testStrictProfileConfiguration() {
  const python = findTestPython();
  assert.ok(python, "a Python interpreter with curl_cffi is required for TLS tests");
  const workerPath = fileURLToPath(new URL("../src/tls_transport.py", import.meta.url));
  const script = String.raw`
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("tosub2_tls_transport", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class FakeSession:
    def close(self):
        pass

class FakeRequests:
    attempts = []

    @classmethod
    def Session(cls, impersonate, proxy, **options):
        cls.attempts.append(impersonate)
        if impersonate == "chrome146":
            raise RuntimeError("Impersonating chrome146 is not supported")
        return FakeSession()

module.requests = FakeRequests
worker = module.Worker()
try:
    worker.configure(None, "chrome146")
except module.TlsProfileUnsupportedError as error:
    assert error.code == "TLS_PROFILE_UNSUPPORTED"
else:
    raise AssertionError("unsupported impersonation must not silently fall back")
assert FakeRequests.attempts == ["chrome146"], FakeRequests.attempts
`;
  const result = spawnSync(python.command, [...python.args, "-c", script, workerPath], {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    windowsHide: true,
  });
  assert.equal(result.status, 0, `strict TLS profile configuration failed:\n${result.stderr || result.stdout}`);

  const transport = new TlsFingerprintTransport({ enabled: true, profile: "chrome146" });
  transport.send = async (message) => {
    assert.equal(message.operation, "configure");
    assert.equal(message.impersonate, "chrome146");
    assert.equal(message.verifyTls, true);
    return { configured: true, profile: "chrome145" };
  };
  await assert.rejects(
    transport.configure(null),
    (error) => error.code === "TLS_PROFILE_MISMATCH",
  );
  await transport.close();
}

function testCloudflareWorkerSessionReuse() {
  const python = findTestPython();
  assert.ok(python, "a Python interpreter is required for Cloudflare worker tests");
  const workerPath = fileURLToPath(new URL("../src/tls_transport.py", import.meta.url));
  const script = String.raw`
import base64
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("tosub2_tls_transport", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

active_session = object()
captured = {}
user_agent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36"
browser_identity = {
    "profile": "chrome146",
    "browserMajorVersion": 146,
    "userAgent": user_agent,
    "secChUaPlatform": '"macOS"',
    "platform": "MacIntel",
    "locale": "zh-CN",
    "languages": ["zh-CN", "zh", "en"],
    "acceptLanguage": "zh-CN,zh;q=0.9,en;q=0.8",
    "timezoneId": "Asia/Shanghai",
    "screen": {"width": 1920, "height": 1080},
    "devicePixelRatio": 1,
    "hardwareConcurrency": 8,
    "deviceMemory": 8,
    "colorDepth": 24,
    "pixelDepth": 24,
}

class FakeSolver:
    @staticmethod
    def solve_challenge(session, **kwargs):
        assert session is active_session
        captured.update(kwargs)
        return {"ok": True, "status": 200, "clearance": True}

module.CLOUDFLARE_SOLVER = FakeSolver()
worker = module.Worker()
worker.session = active_session
result = worker.solve_cloudflare({
    "url": "https://chatgpt.com/api/test",
    "challengeBody": base64.b64encode(b"<script>window._cf_chl_opt={}</script>").decode("ascii"),
    "userAgent": user_agent,
    "browserIdentity": browser_identity,
    "nodeCommand": "/usr/local/bin/node",
    "solverTimeoutMs": 70000,
})
assert result["ok"] is True
assert captured["challenge_url"] == "https://chatgpt.com/api/test"
assert captured["verification_url"] == "https://chatgpt.com/"
assert captured["timeout_seconds"] == 70
assert captured["node_command"] == "/usr/local/bin/node"
`;
  const result = spawnSync(python.command, [...python.args, "-c", script, workerPath], {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    windowsHide: true,
  });
  assert.equal(result.status, 0, `Cloudflare worker session reuse test failed:\n${result.stderr || result.stdout}`);
}

function testCloudflareClearanceScope() {
  const python = findTestPython();
  assert.ok(python, "a Python interpreter is required for Cloudflare cookie tests");
  const solverPath = fileURLToPath(new URL("../src/cloudflare-ctf/cloudflare_solver.py", import.meta.url));
  const script = String.raw`
import importlib.util
import sys
import time
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("tosub2_cloudflare_solver", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

now = time.time()
cookies = [
    SimpleNamespace(name="cf_clearance", value="chatgpt-current", domain=".chatgpt.com", path="/", expires=now + 3600),
    SimpleNamespace(name="cf_clearance", value="auth-expired", domain=".openai.com", path="/", expires=now - 60),
]
session = SimpleNamespace(cookies=SimpleNamespace(jar=cookies))
assert module.clearance_values(session, "https://chatgpt.com/") == {"chatgpt-current"}
assert module.clearance_values(session, "https://auth.openai.com/api/accounts/authorize") == set()

cookies.append(SimpleNamespace(
    name="cf_clearance", value="auth-current", domain=".openai.com", path="/", expires=now + 3600,
))
baseline = module.clearance_values(session, "https://auth.openai.com/api/accounts/authorize")
assert baseline == {"auth-current"}
cookies[-1].value = "auth-refreshed"
current = module.clearance_values(session, "https://auth.openai.com/api/accounts/authorize")
assert current - baseline == {"auth-refreshed"}
`;
  const result = spawnSync(python.command, [...python.args, "-c", script, solverPath], {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    windowsHide: true,
  });
  assert.equal(result.status, 0, `Cloudflare cookie scope test failed:\n${result.stderr || result.stdout}`);
}

function testSentinelWorkerSessionReuse() {
  const python = findTestPython();
  assert.ok(python, "a Python interpreter is required for Sentinel worker tests");
  const workerPath = fileURLToPath(new URL("../src/tls_transport.py", import.meta.url));
  const script = String.raw`
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("tosub2_tls_transport", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

active_session = object()
captured = {}
user_agent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"
browser_identity = {
    "profile": "chrome145",
    "browserMajorVersion": 145,
    "userAgent": user_agent,
    "secChUaPlatform": '"macOS"',
    "platform": "MacIntel",
    "locale": "zh-CN",
    "languages": ["zh-CN", "zh", "en"],
    "acceptLanguage": "zh-CN,zh;q=0.9,en;q=0.8",
    "timezoneId": "Asia/Shanghai",
    "screen": {"width": 1920, "height": 1080},
    "devicePixelRatio": 1,
    "hardwareConcurrency": 8,
    "deviceMemory": 8,
    "colorDepth": 24,
    "pixelDepth": 24,
}

class FakeSentinelClient:
    instances = []
    def __init__(self, **kwargs):
        assert kwargs["client"] is active_session
        captured.update(kwargs)
        self.closed = False
        self.flows = []
        FakeSentinelClient.instances.append(self)
    def token(self, flow):
        self.flows.append(flow)
        return '{"p":"proof","t":null,"c":"token","id":"device","flow":"' + flow + '"}'
    def session_observer_token(self, flow):
        return '{"so":{"required":true},"c":"collector","id":"device","flow":"' + flow + '"}'
    def close(self):
        self.closed = True

module.SentinelClient = FakeSentinelClient
worker = module.Worker()
worker.session = active_session
result = worker.generate_sentinel_tokens({
    "flow": "password_verify",
    "deviceID": "device",
    "pageUrl": "https://auth.openai.com/log-in/password",
    "userAgent": user_agent,
    "browserIdentity": browser_identity,
    "nodeCommand": "/usr/local/bin/node",
})
second = worker.generate_sentinel_tokens({
    "flow": "email_otp_validate",
    "deviceID": "device",
    "pageUrl": "https://auth.openai.com/email-verification",
    "userAgent": user_agent,
    "browserIdentity": browser_identity,
    "nodeCommand": "/usr/local/bin/node",
})
assert '"flow":"password_verify"' in result["token"]
assert '"flow":"email_otp_validate"' in second["token"]
assert result["soToken"] is not None
assert captured["device_id"] == "device"
assert captured["page_url"].endswith("/log-in/password")
assert len(FakeSentinelClient.instances) == 1
assert FakeSentinelClient.instances[0].flows == ["password_verify", "email_otp_validate"]
assert FakeSentinelClient.instances[0].closed is False
`;
  const result = spawnSync(python.command, [...python.args, "-c", script, workerPath], {
    encoding: "utf8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    windowsHide: true,
  });
  assert.equal(result.status, 0, `Sentinel worker session reuse test failed:\n${result.stderr || result.stdout}`);
}

async function testSharedDirectProfileCatalog() {
  let factoryCalls = 0;
  let listCalls = 0;
  let closeCalls = 0;
  let releaseList;
  const gate = new Promise((resolve) => { releaseList = resolve; });
  const catalog = new DirectTlsProfileCatalog({
    transportFactory: () => {
      factoryCalls += 1;
      return {
        async listSupportedProfiles() {
          listCalls += 1;
          await gate;
          return ["chrome142", "chrome146", "chrome142", "safari15_3", "safari153", "firefox135"];
        },
        async close() {
          closeCalls += 1;
        },
      };
    },
  });

  const pending = Array.from({ length: 20 }, () => catalog.list());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(factoryCalls, 1, "20 concurrent jobs must share one TLS profile catalog load");
  assert.equal(listCalls, 1, "the shared catalog must only read local capabilities once");
  releaseList();
  assert.deepEqual(
    await Promise.all(pending),
    Array(20).fill(["chrome146", "chrome142", "safari153", "firefox135"]),
  );
  assert.equal(closeCalls, 1);
  const cached = await catalog.list();
  assert.deepEqual(cached, ["chrome146", "chrome142", "safari153", "firefox135"]);
  cached.push("chrome999");
  assert.deepEqual(await catalog.list(), ["chrome146", "chrome142", "safari153", "firefox135"]);
  assert.equal(factoryCalls, 1, "a successful catalog load must remain cached");

  let retryFactoryCalls = 0;
  const retryCatalog = new DirectTlsProfileCatalog({
    transportFactory: () => {
      retryFactoryCalls += 1;
      const attempt = retryFactoryCalls;
      return {
        async listSupportedProfiles() {
          if (attempt === 1) throw new Error("temporary probe failure");
          return ["chrome141"];
        },
        async close() {},
      };
    },
  });
  await assert.rejects(retryCatalog.list(), /temporary probe failure/);
  assert.deepEqual(await retryCatalog.list(), ["chrome141"]);
  assert.equal(retryFactoryCalls, 2, "a failed catalog load must be retryable");

  const emptyCatalog = new DirectTlsProfileCatalog({
    transportFactory: () => ({
      async listSupportedProfiles() {
        return [];
      },
      async close() {},
    }),
  });
  assert.deepEqual(await emptyCatalog.list(), []);
  assert.deepEqual(await emptyCatalog.list(), []);

  const originalListSupportedProfiles = TlsFingerprintTransport.prototype.listSupportedProfiles;
  const originalClose = TlsFingerprintTransport.prototype.close;
  let processCatalogLoads = 0;
  TlsFingerprintTransport.prototype.listSupportedProfiles = async () => {
    processCatalogLoads += 1;
    return ["chrome140"];
  };
  TlsFingerprintTransport.prototype.close = async () => {};
  try {
    const firstProcessCatalog = new DirectTlsProfileCatalog();
    const secondProcessCatalog = new DirectTlsProfileCatalog();
    assert.deepEqual(await Promise.all([
      firstProcessCatalog.list(),
      secondProcessCatalog.list(),
    ]), [["chrome140"], ["chrome140"]]);
    assert.equal(processCatalogLoads, 1, "default catalogs must share one process capability load");
  } finally {
    TlsFingerprintTransport.prototype.listSupportedProfiles = originalListSupportedProfiles;
    TlsFingerprintTransport.prototype.close = originalClose;
  }
}

function testBrowserIdentity() {
  const modern = browserIdentityForTlsProfile("chrome145");
  assert.match(modern.userAgent, /Macintosh; Intel Mac OS X 10_15_7/);
  assert.match(modern.userAgent, /Chrome\/145\.0\.0\.0/);
  assert.equal(modern.secChUaPlatform, '"macOS"');
  assert.equal(modern.platform, "MacIntel");
  assert.equal(modern.browserMajorVersion, 145);
  const legacy = browserIdentityForTlsProfile("chrome116");
  assert.match(legacy.userAgent, /Windows NT 10\.0; Win64; x64/);
  assert.match(legacy.userAgent, /Chrome\/116\.0\.0\.0/);
  assert.equal(legacy.secChUaPlatform, '"Windows"');
  assert.equal(legacy.platform, "Win32");
}

async function testDynamicSentinelTransportMessage() {
  const sentinelTransport = new TlsFingerprintTransport({ enabled: true, profile: "chrome145" });
  sentinelTransport.send = async (message) => {
    assert.equal(message.operation, "generate_sentinel_tokens");
    assert.equal(message.flow, "oauth_create_account");
    assert.equal(message.deviceID, "identity-device-id");
    assert.equal(message.pageUrl, "https://auth.openai.com/about-you");
    assert.match(message.userAgent, /Chrome\/145\.0\.0\.0/);
    assert.equal(message.browserIdentity.platform, "MacIntel");
    assert.equal(message.browserIdentity.languages[0], "zh-CN");
    return { token: '{"c":"dynamic-token"}', soToken: '{"so":true}' };
  };
  const tokens = await sentinelTransport.generateSentinelTokens({
    flow: "oauth_create_account",
    deviceID: "identity-device-id",
    pageUrl: "https://auth.openai.com/about-you",
  });
  assert.deepEqual(tokens, { token: '{"c":"dynamic-token"}', soToken: '{"so":true}' });
}

function findTestPython() {
  const configured = String(process.env.TOSUB2_PYTHON || "").trim();
  const candidates = configured
    ? [{ command: configured, args: [] }]
    : process.platform === "win32"
      ? [{ command: "python", args: [] }, { command: "py", args: ["-3"] }]
      : [{ command: "python3", args: [] }, { command: "python", args: [] }];
  return candidates.find((candidate) => spawnSync(candidate.command, [...candidate.args, "-c", "import curl_cffi"], {
    stdio: "ignore",
    windowsHide: true,
  }).status === 0) || null;
}
