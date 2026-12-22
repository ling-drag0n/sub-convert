import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateSub2ApiOutput } from "../src/job-output.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-auth-preference-"));
const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const mockServer = spawn(process.execPath, [
  path.join(projectRoot, "test", "mock-password-mfa-server.mjs"),
  String(port),
], {
  cwd: projectRoot,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let serverLogs = "";
let scenarioCount = 0;
mockServer.stdout.setEncoding("utf8");
mockServer.stderr.setEncoding("utf8");
mockServer.stdout.on("data", (chunk) => { serverLogs = `${serverLogs}${chunk}`.slice(-20_000); });
mockServer.stderr.on("data", (chunk) => { serverLogs = `${serverLogs}${chunk}`.slice(-20_000); });
const serverExit = new Promise((resolve) => mockServer.once("exit", resolve));

try {
  await waitForServer();

  const passwordFirst = await runScenario("password-first@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
  });
  assert.equal(passwordFirst.result.code, 0, processFailure(passwordFirst.result));
  assert.match(passwordFirst.result.output, /\[ok\] Password accepted/);
  assert.match(passwordFirst.result.output, /\[ok\] 2FA verification accepted/);
  assert.equal(passwordFirst.events.find((event) => event.type === "signin")?.connection, "password");
  assert.deepEqual(passwordFirst.events.map((event) => event.type), [
    "signin",
    "identify",
    "password_verify",
    "mfa_issue",
    "mfa_verify",
  ]);

  const upstreamEmail = await runScenario("forced-email@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
  });
  assert.equal(upstreamEmail.result.code, 0, processFailure(upstreamEmail.result));
  assert.match(upstreamEmail.result.output, /\[ok\] Password accepted/);
  assert.doesNotMatch(upstreamEmail.result.output, /> GET .*\/email-verification/,
    "密码优先认证不得先 GET 邮箱验证页");
  assert.equal(upstreamEmail.events.find((event) => event.type === "signin")?.connection, "password");
  assert.equal(upstreamEmail.events.find((event) => event.type === "identify")?.accepted, true);
  assert.deepEqual(upstreamEmail.events.map((event) => event.type), [
    "signin", "identify", "password_verify", "mfa_issue", "mfa_verify",
  ]);
  console.log(`[verified] initial email page: ${upstreamEmail.events.map((event) => event.type).join(" -> ")}`);

  const identifyCallback = await runScenario("identify-callback@example.com", {
    password: "local-test-password",
  });
  assert.equal(identifyCallback.result.code, 0, processFailure(identifyCallback.result));
  assert.equal(identifyCallback.events.find((event) => event.type === "identify")?.accepted, true);
  assert.equal(identifyCallback.events.some((event) => event.type === "password_verify"), false);
  assert.deepEqual(identifyCallback.events.map((event) => event.type), [
    "signin", "identify",
  ]);

  const passwordLink = await runScenario("password-link@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
  });
  assert.equal(passwordLink.result.code, 0, processFailure(passwordLink.result));
  assert.match(passwordLink.result.output, /\[ok\] Password accepted/);
  assert.equal(passwordLink.events.some((event) => event.type === "email_otp"), false);
  assert.equal(passwordLink.events.find((event) => event.type === "identify")?.accepted, true);
  assert.ok(passwordLink.events.some((event) => event.type === "password_verify"));

  const passwordFallback = await runScenario("password-not-supported@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
  });
  assert.equal(passwordFallback.result.code, 0, processFailure(passwordFallback.result));
  assert.match(passwordFallback.result.output, /Password route unavailable; continue the original upstream authentication flow/);
  assert.deepEqual(passwordFallback.events.map((event) => event.type), [
    "signin", "identify", "password_verify", "session_dump", "email_otp", "mfa_issue", "mfa_verify",
  ]);
  assert.equal(passwordFallback.events.filter((event) => event.type === "password_verify").length, 1);
  assert.ok(passwordFallback.events.some((event) => event.type === "mfa_verify" && event.accepted),
    "密码失败后的邮箱验证不能跳过上游仍要求的 MFA");

  const unavailableWithFactor = await runScenario("password-unavailable-with-factor@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
  });
  assert.equal(unavailableWithFactor.result.code, 0, processFailure(unavailableWithFactor.result));
  assert.deepEqual(unavailableWithFactor.events.map((event) => event.type), [
    "signin", "identify", "password_verify", "mfa_issue", "mfa_verify",
  ]);
  assert.equal(unavailableWithFactor.events.some((event) => event.type === "email_otp"), false,
    "密码路由不可用不代表当前事务没有真实 TOTP，已有因子仍应优先使用");

  for (const routeStatus of [404, 405]) {
    const unavailable = await runScenario(`password-route-${routeStatus}@example.com`, {
      password: "local-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
      inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
    });
    assert.equal(unavailable.result.code, 0, processFailure(unavailable.result));
    assert.ok(unavailable.events.some((event) => event.type === "identify" && event.accepted));
    assert.equal(unavailable.events.filter((event) => event.type === "password_verify").length, 1);
    assert.ok(unavailable.events.some((event) => event.type === "email_otp" && event.accepted));
  }

  const structuredError = await runScenario("password-structured-error@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
  });
  assert.equal(structuredError.result.code, 0, processFailure(structuredError.result));
  assert.equal(structuredError.events.filter((event) => event.type === "password_verify").length, 1);
  assert.ok(structuredError.events.some((event) => event.type === "email_otp" && event.accepted));

  const pageAlternative = await runScenario("password-page-alternative@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
  });
  assert.equal(pageAlternative.result.code, 0, processFailure(pageAlternative.result));
  assert.deepEqual(pageAlternative.events.map((event) => event.type), [
    "signin", "identify", "password_verify", "session_dump", "email_otp", "mfa_issue", "mfa_verify",
  ]);

  const passwordThenEmail = await runScenario("password-email-after-success@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
  });
  assert.equal(passwordThenEmail.result.code, 0, processFailure(passwordThenEmail.result));
  assert.ok(passwordThenEmail.events.some((event) => event.type === "password_verify" && event.accepted));
  assert.ok(passwordThenEmail.events.some((event) => event.type === "email_otp" && event.accepted));
  assert.ok(passwordThenEmail.events.some((event) => event.type === "mfa_verify" && event.accepted));

  const pageFactor = await runScenario("password-email-with-factor@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
  });
  assert.equal(pageFactor.result.code, 0, processFailure(pageFactor.result));
  assert.equal(pageFactor.events.some((event) => event.type === "email_otp"), false);
  assert.ok(pageFactor.events.some((event) => event.type === "mfa_issue"));
  assert.ok(pageFactor.events.some((event) => event.type === "mfa_verify" && event.accepted));

  for (const email of ["password-email-cookie-factor@example.com", "password-email-minimized-factor@example.com"]) {
    const cookieFactor = await runScenario(email, {
      password: "local-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
    });
    assert.equal(cookieFactor.result.code, 0, processFailure(cookieFactor.result));
    assert.deepEqual(cookieFactor.events.map((event) => event.type), [
      "signin", "identify", "password_verify", "mfa_issue", "mfa_verify",
    ]);
  }

  const optionalTotp = await runScenario("totp-optional-then-mandatory@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
  });
  assert.equal(optionalTotp.result.code, 0, processFailure(optionalTotp.result));
  assert.deepEqual(optionalTotp.events.map((event) => event.type), [
    "signin", "identify", "password_verify", "mfa_issue", "email_otp", "mfa_issue", "mfa_verify",
  ]);
  assert.equal(optionalTotp.events.filter((event) => event.type === "mfa_verify").length, 1);
  assert.ok(optionalTotp.events.some((event) => event.type === "mfa_verify" && event.accepted));
  assert.equal(optionalTotp.events.findIndex((event) => event.type === "mfa_verify")
    > optionalTotp.events.findIndex((event) => event.type === "email_otp"), true);

  for (const email of [
    "password-email-dump-client-auth@example.com",
    "password-email-dump-oai-client@example.com",
    "password-email-dump-minimized@example.com",
    "password-email-dump-top-level@example.com",
  ]) {
    const dumpedFactor = await runScenario(email, {
      password: "local-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
    });
    assert.equal(dumpedFactor.result.code, 0, processFailure(dumpedFactor.result));
    assert.equal(dumpedFactor.events.filter((event) => event.type === "session_dump").length, 1);
    assert.equal(dumpedFactor.events.some((event) => event.type === "email_otp"), false);
    assert.ok(dumpedFactor.events.some((event) => event.type === "mfa_issue"));
    assert.ok(dumpedFactor.events.some((event) => event.type === "mfa_verify" && event.accepted));
  }

  for (const email of [
    "password-email-dump-no-factor@example.com",
    "password-email-dump-recovery-only@example.com",
    "password-email-dump-404@example.com",
    "password-email-dump-405@example.com",
  ]) {
    const noFactor = await runScenario(email, {
      password: "local-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
      inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
    });
    assert.equal(noFactor.result.code, 0, processFailure(noFactor.result));
    assert.equal(noFactor.events.filter((event) => event.type === "session_dump").length, 1);
    assert.ok(noFactor.events.some((event) => event.type === "email_otp" && event.accepted));
    assert.equal(noFactor.events.some((event) => event.type === "mfa_issue"), false);
  }

  for (const email of [
    "password-email-dump-429@example.com",
    "password-email-dump-503@example.com",
    "password-email-dump-non-json@example.com",
    "password-email-dump-error@example.com",
    "password-email-dump-empty@example.com",
    "password-email-dump-null-wrapper@example.com",
  ]) {
    const invalidDump = await runScenario(email, {
      password: "local-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
    });
    assert.notEqual(invalidDump.result.code, 0, `${email} 的 dump 异常不能静默降级邮箱`);
    assert.equal(invalidDump.events.filter((event) => event.type === "session_dump").length, 1);
    assert.equal(invalidDump.events.some((event) => event.type === "email_otp"), false);
  }

  const totpFallback = await runScenario("totp-email-fallback@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
  });
  assert.equal(totpFallback.result.code, 0, processFailure(totpFallback.result));
  assert.match(totpFallback.result.output, /Preferred TOTP route unavailable; continue the original upstream verification/);
  assert.ok(totpFallback.events.some((event) => event.type === "mfa_issue"));
  assert.equal(totpFallback.events.filter((event) => event.type === "mfa_verify").length, 1);
  assert.ok(totpFallback.events.some((event) => event.type === "mfa_verify" && !event.accepted));
  assert.ok(totpFallback.events.some((event) => event.type === "email_otp" && event.accepted));
  assert.ok(totpFallback.events.findIndex((event) => event.type === "mfa_verify")
    < totpFallback.events.findIndex((event) => event.type === "email_otp"));

  const totpManual = await runScenario("totp-no-fallback@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /2FA OTP \(6 digits, q=quit/, value: "654321" }],
  });
  assert.equal(totpManual.result.code, 0, processFailure(totpManual.result));
  assert.match(totpManual.result.output, /code generated from the configured 2FA key was rejected/);
  assert.match(totpManual.result.output, /\[ok\] 2FA verification accepted/);
  assert.equal(totpManual.events.some((event) => event.type === "email_otp"), false);
  assert.deepEqual(totpManual.events.filter((event) => event.type === "mfa_verify")
    .map((event) => event.accepted), [false, true]);

  for (const email of ["totp-issue-alternative@example.com", "totp-issue-rejected@example.com"]) {
    const alternative = await runScenario(email, {
      password: "local-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
      inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
    });
    assert.equal(alternative.result.code, 0, processFailure(alternative.result));
    assert.equal(alternative.events.some((event) => event.type === "mfa_verify"), false);
    assert.ok(alternative.events.some((event) => event.type === "email_otp" && event.accepted));
  }

  const requiredTotp = await runScenario("totp-required-unavailable@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
  });
  assert.notEqual(requiredTotp.result.code, 0);
  assert.match(requiredTotp.result.output, /unsupported_auth_method/);
  assert.equal(requiredTotp.events.filter((event) => event.type === "mfa_issue").length, 1);
  assert.equal(requiredTotp.events.some((event) => event.type === "mfa_verify"), false);
  assert.equal(requiredTotp.events.some((event) => event.type === "email_otp"), false,
    "必需 MFA 的路由异常必须中断，不按可选 TOTP 的策略切换");

  const manualPassword = await runScenario("password-manual@example.com", {
    password: "fixture-wrong-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Password \(q=quit/, value: "local-test-password" }],
  });
  assert.equal(manualPassword.result.code, 0, processFailure(manualPassword.result));
  assert.deepEqual(manualPassword.events.filter((event) => event.type === "password_verify")
    .map((event) => event.accepted), [false, true]);
  assert.equal(manualPassword.events.some((event) => event.type === "email_otp"), false);

  const invalidCredentials = await runScenario("password-invalid-credentials@example.com", {
    password: "local-test-password",
    inputSteps: [{ pattern: /Password \(q=quit/, value: "q" }],
  });
  assert.notEqual(invalidCredentials.result.code, 0);
  assert.match(invalidCredentials.result.output, /Stopped before password validation/);
  assert.equal(invalidCredentials.events.filter((event) => event.type === "password_verify").length, 1);
  assert.equal(invalidCredentials.events.some((event) => event.type === "email_otp"), false);

  const passwordlessRequired = await runScenario("passwordless-required@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Email OTP \(r=resend/, value: "123456" }],
  });
  assert.equal(passwordlessRequired.result.code, 0, processFailure(passwordlessRequired.result));
  assert.equal(passwordlessRequired.events.filter((event) => event.type === "password_verify").length, 1);
  assert.ok(passwordlessRequired.events.some((event) => event.type === "email_otp" && event.accepted));

  for (const stage of ["password", "totp"]) {
    const statuses = stage === "password"
      ? [[409, "invalid_auth_session"], [409, "invalid_state"], [429, "rate_limited"], [503, "upstream_failure"]]
      : [[429, "rate_limited"], [503, "upstream_failure"]];
    for (const [status, code] of statuses) {
      const failed = await runScenario(`${stage}-status-${status}-${code}@example.com`, {
        password: "local-test-password",
        totpSecret: "JBSWY3DPEHPK3PXP",
      });
      assert.notEqual(failed.result.code, 0,
        `${stage} ${status} ${code} 限流或服务异常必须停止当前认证，不误走替代路线`);
      assert.match(failed.result.output, new RegExp(`HTTP ${status}`));
      assert.equal(failed.events.some((event) => event.type === "email_otp"), false);
      assert.equal(failed.events.filter((event) =>
        event.type === (stage === "password" ? "password_verify" : "mfa_verify")).length, 1);
    }
  }

  const security = await runScenario("password-security-check@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
  });
  assert.equal(security.result.code, 1);
  assert.match(security.result.output, /\[verification-stopped:security_challenge_required\]/);
  assert.doesNotMatch(security.result.output, /\[proxy-risk-retry\]/);
  assert.equal(security.events.filter((event) => event.type === "password_verify").length, 1);
  assert.equal(security.events.some((event) => event.type === "mfa_verify"), false);
  assert.equal(security.events.some((event) => event.type === "email_otp"), false);

  const crossOrigin = await runScenario("password-cross-origin@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    inputSteps: [{ pattern: /Password \(q=quit/, value: "q" }],
  });
  assert.notEqual(crossOrigin.result.code, 0);
  assert.match(crossOrigin.result.output, /Stopped before password validation/);
  assert.equal(crossOrigin.events.some((event) => event.type === "email_otp"), false);

  const externalMfa = await runScenario("password-external-mfa@example.com", {
    password: "local-test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
  });
  assert.notEqual(externalMfa.result.code, 0);
  assert.match(externalMfa.result.output, /MFA_CHALLENGE_INVALID/);
  assert.equal(externalMfa.events.some((event) => event.type === "mfa_verify"), false);

  for (const email of ["mfa-state-verified@example.com", "totp-state-verified@example.com"]) {
    const verifiedState = await runScenario(email, {
      password: "local-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
    });
    assert.notEqual(verifiedState.result.code, 0);
    assert.match(verifiedState.result.output, /MFA_STATE_UNCONFIRMED/);
    assert.equal(verifiedState.events.some((event) => event.type === "mfa_issue"), false);
    assert.equal(verifiedState.events.some((event) => event.type === "mfa_verify"), false);
  }

  console.log(`auth preference protocol tests passed: ${scenarioCount} 本地场景，密码优先、上游切换、MFA 与同一会话验证通过`);
} catch (error) {
  error.message = `${error.message}\nMock server output:\n${serverLogs}`;
  throw error;
} finally {
  if (isRunning(mockServer)) mockServer.kill("SIGKILL");
  await Promise.race([serverExit, delay(2_000)]);
  await fs.rm(tempRoot, { recursive: true, force: true });
}

async function runScenario(email, { password = "", totpSecret = "", inputSteps = [] } = {}) {
  const outputPath = path.join(tempRoot, `${email.replace(/[^a-z0-9]+/gi, "-")}.json`);
  const checkpointPath = path.join(tempRoot, `${email.replace(/[^a-z0-9]+/gi, "-")}.checkpoint.json`);
  const result = await runNode([
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--email", email,
    "--chatgpt-base", baseUrl,
    "--auth-base", baseUrl,
    "--output-mode", "sub2api",
    "--sub2api-out", outputPath,
    "--checkpoint", checkpointPath,
    "--verbose",
  ], {
    CHATGPT_LOGIN_PASSWORD: password,
    CHATGPT_TOTP_SECRET: totpSecret,
    CHATGPT_PROXY_URL: "",
  }, inputSteps);
  const state = await fetch(`${baseUrl}/__test/state`).then((response) => response.json());
  const events = state.requestEvents || [];
  assert.equal(state.webBootstrapRequestCount, 0,
    `${email} direct OAuth 不得访问 ChatGPT Web bootstrap`);
  assert.equal(events[0]?.flow, "oauth", `${email} 应从 direct OAuth 入口开始`);
  for (const event of events.filter((item) => item.type !== "signin")) {
    assert.equal(event.sameSession, true, `${email} 切换认证步骤不得更换原 Session`);
    assert.equal(event.sameDevice, true, `${email} 实际请求头、Sentinel 和 Cookie 的设备 ID 必须保持一致`);
  }
  const deviceIds = events.map((event) => event.deviceId).filter(Boolean);
  assert.ok(deviceIds.length);
  assert.equal(new Set(deviceIds).size, 1, `${email} 同一登录流程应保持 device ID 不变`);
  if (result.code === 0) {
    const saved = JSON.parse(await fs.readFile(outputPath, "utf8"));
    validateSub2ApiOutput(saved, email);
    const account = saved.accounts?.find((candidate) => candidate?.credentials?.email === email);
    assert.ok(account, `${email} 输出缺少匹配账号`);
    assert.equal(account.credentials?.chatgpt_account_id, "mock-account-id");
    assert.equal(account.extra?.account_id, "mock-account-id");
    assert.equal(account.extra?.chatgpt_account_id, "mock-account-id");
    assert.notEqual(decodeJwtPayload(account.credentials?.id_token).sid, "mock-account-id");
  } else {
    await assert.rejects(fs.access(outputPath), { code: "ENOENT" });
  }
  scenarioCount += 1;
  return { result, events };
}

async function runNode(args, extraEnv, inputSteps = []) {
  const child = spawn(process.execPath, args, {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      TOSUB2_TEST_SENTINEL_TOKEN: "mock-password-verify-challenge",
      TOSUB2_TEST_SENTINEL_SO_TOKEN: "mock-so-token",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let interactionTail = "";
  let stepIndex = 0;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout = `${stdout}${chunk}`.slice(-40_000);
    interactionTail = `${interactionTail}${chunk}`.slice(-4_000);
    const step = inputSteps[stepIndex];
    if (step?.pattern.test(interactionTail)) {
      child.stdin.write(`${step.value}\n`);
      stepIndex += 1;
      if (stepIndex >= inputSteps.length) child.stdin.end();
      interactionTail = "";
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-40_000); });
  if (inputSteps.length === 0) child.stdin.end();
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code: code ?? 1, signal }));
  });
  let timer;
  try {
    const result = await Promise.race([
      closed,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 10_000); }),
    ]);
    if (!result) {
      child.kill("SIGKILL");
      await closed;
      throw new Error(
        `authorization scenario timed out: ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    return { ...result, output: `${stdout}\n${stderr}` };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForServer() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (mockServer.exitCode !== null) throw new Error(`mock server exited with code ${mockServer.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/`);
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error(`mock server did not start at ${baseUrl}`);
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function processFailure(result) {
  return `authorization scenario failed with code ${result.code} and signal ${result.signal || "none"}:\n${result.output}`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeJwtPayload(token) {
  const encoded = String(token || "").split(".")[1];
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
}

function isRunning(processHandle) {
  return processHandle.exitCode === null && processHandle.signalCode === null;
}
