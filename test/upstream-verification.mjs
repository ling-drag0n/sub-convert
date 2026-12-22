import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertNoVerificationPage, verificationFailureCode } from "../src/upstream-verification.mjs";
import { getAutoRepairEligibility } from "../src/console/domain/sub2api-config.mjs";
import { TlsFingerprintTransport } from "../src/tls-transport.mjs";

test("安全校验只认明确的验证页或响应头，不根据普通 CDN 资源下结论", () => {
  const html = new Headers({ "content-type": "text/html" });
  const challenge = { code: "security_challenge_required" };
  assert.throws(() => assertNoVerificationPage(html, '<form id="challenge-form"></form>'), challenge);
  assert.throws(() => assertNoVerificationPage(html, "<html><script>window._cf_chl_opt={}</script></html>"), challenge);
  assert.throws(() => assertNoVerificationPage(new Headers({ "cf-mitigated": "challenge" }), ""), challenge);
  assert.throws(() => assertNoVerificationPage(new Headers({ "content-type": "text/plain" }),
    "Cloudflare challenge page"), challenge);
  assert.doesNotThrow(() => assertNoVerificationPage(
    new Headers({ "content-type": "text/html", "cf-mitigated": "challenge" }),
    "<html><title>Check your email</title><input name=\"code\"></html>",
  ));
  assert.doesNotThrow(() => assertNoVerificationPage(html,
    '<html><title>Sign in</title><script src="/cdn-cgi/scripts/asset.js"></script></html>'));
  assert.doesNotThrow(() => assertNoVerificationPage(new Headers({ "content-type": "application/json" }),
    '{"message":"_cf_chl_opt"}'));
  assert.equal(verificationFailureCode(new Error("RuntimeError: Incomplete Sentinel token keys: [redacted]")),
    "security_verification_incomplete");
  assert.equal(verificationFailureCode(new Error("Unrelated error")), null);
  for (const verificationFailure of ["security_challenge_required", "security_verification_incomplete"]) {
    const job = { lastAuthAutomated: true, password: "fixture", verificationFailure };
    assert.equal(getAutoRepairEligibility(job).eligible, false);
  }
});

test("邮箱验证页面的通用脚本不阻断认证状态机，明确挑战标记仍停止", () => {
  const headers = new Headers({ "content-type": "text/html" });
  const emailPage = '<html><title>Check your email</title><script src="/cdn-cgi/challenge-platform/asset.js"></script></html>';
  assert.doesNotThrow(() => assertNoVerificationPage(headers, emailPage, {
    url: "https://fixture.invalid/email-verification?state=fixture-private", status: 200,
  }));
  assert.throws(() => assertNoVerificationPage(headers, '<form id="challenge-form"></form>', {
    url: "https://fixture.invalid/email-verification", status: 200,
  }),
    { code: "security_challenge_required" });
  assert.throws(() => assertNoVerificationPage(headers,
    '<html><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/challenge.js"></script></html>', {
    url: "https://fixture.invalid/?next=/email-verification",
  }), { code: "security_challenge_required" });
});

test("登录的页面导航和 JSON 请求遇到明确验证页时均只发一次请求", async (t) => {
  const transport = new TlsFingerprintTransport({ profile: "chrome146", cloudflareSolver: false });
  t.after(() => transport.close());
  for (const [accept, status] of [["text/html", 200], ["application/json", 403]]) {
    let requests = 0;
    transport.send = async ({ operation }) => {
      if (operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
      assert.equal(operation, "request");
      requests++;
      return {
        status, headers: [["content-type", "text/html"]],
        body: Buffer.from('<html><form id="challenge-form"></form></html>').toString("base64"),
      };
    };
    await assert.rejects(transport.fetch("https://fixture.invalid/", {
      headers: { accept }, retryRiskControl: true,
    }), { code: "security_challenge_required" });
    assert.equal(requests, 1);
  }
});

test("邮箱验证页面的通用脚本不触发传输层安全中止", async (t) => {
  const transport = new TlsFingerprintTransport({ profile: "chrome146", cloudflareSolver: false });
  t.after(() => transport.close());
  let requests = 0;
  transport.send = async ({ operation }) => {
    if (operation === "configure") return { profile: "chrome146", identityProfile: "chrome146" };
    assert.equal(operation, "request");
    requests++;
    return {
      status: 200, headers: [["content-type", "text/html"]],
      body: Buffer.from('<html><script src="/cdn-cgi/challenge-platform/asset.js"></script></html>').toString("base64"),
    };
  };
  const response = await transport.fetch("https://fixture.invalid/email-verification/?state=fixture-private", {
    headers: { accept: "text/html" }, retryRiskControl: true,
  });
  assert.equal(response.status, 200);
  assert.equal(requests, 1);
});

test("HTTP 200 验证页终止本地模拟登录，不再发请求或打印验证参数", { timeout: 15_000 }, async (t) => {
  for (const mode of ["web", "oauth"]) {
    await t.test(mode, (context) => assertStoppedResponse(context,
      '<html><title>Just a moment...</title><form id="challenge-form"></form></html>',
      "security_challenge_required", mode));
  }
});

async function assertStoppedResponse(t, html, expectedCode, mode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-verification-stop-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const seen = [];
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, base);
    seen.push(pathname);
    res.setHeader("content-type", "application/json");
    switch (pathname) {
      case "/":
        res.setHeader("set-cookie", "oai-did=fixture-device; Path=/");
        return res.end("{}");
      case "/api/auth/providers":
        return res.end("{}");
      case "/api/auth/csrf":
        res.setHeader("set-cookie", "__Host-next-auth.csrf-token=fixture-csrf; Path=/");
        return res.end('{"csrfToken":"fixture-csrf"}');
      case "/api/auth/signin/openai":
        return res.end(JSON.stringify({ url: `${base}/redirect?auth_session_logging_id=fixture-log-id` }));
      case "/oauth/authorize":
      case "/redirect":
        res.writeHead(302, { location: "/security-check?auth_page=fixture-verification-page" });
        return res.end();
      case "/security-check":
        res.setHeader("content-type", "text/html");
        return res.end(html);
      default:
        res.writeHead(500);
        return res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(process.execPath, [
    path.resolve(import.meta.dirname, "../src/protocol-login.mjs"),
    "--native-http", "--verbose", "--email", "fixture@example.test",
    "--chatgpt-base", base, "--auth-base", base,
    "--authorization-mode", mode,
    "--checkpoint", path.join(root, "checkpoint.json"),
    "--out", path.join(root, "session.json"),
    "--sub2api-out", path.join(root, "oauth.json"),
  ], {
    windowsHide: true,
    env: {
      NODE_ENV: "test", CHATGPT_LOGIN_PASSWORD: "fixture-password",
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { output += chunk; });
  }
  const exit = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(exit, 1);
  assert.deepEqual(seen, mode === "web" ? [
    "/", "/api/auth/providers", "/api/auth/csrf", "/api/auth/signin/openai", "/redirect", "/security-check",
  ] : ["/oauth/authorize", "/security-check"]);
  assert.ok(output.includes(`[verification-stopped:${expectedCode}] HTTP 200`));
  assert.doesNotMatch(output, /\[proxy-risk-retry\]|\[sentinel\]|\[login\]|fixture-(device|log-id|verification-page|password)/i);
}
