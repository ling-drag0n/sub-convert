import assert from "node:assert/strict";
import test from "node:test";

import { createProtocolObserver } from "../src/console/application/protocol-observer.mjs";

function createJob(overrides = {}) {
  return {
    status: "starting",
    prompt: "",
    lastError: null,
    runMode: "full",
    parserTail: "",
    logs: "",
    password: "fixture-password",
    mailApiUrl: null,
    mailPollToken: null,
    currentPhone: null,
    phoneError: null,
    smsStatus: "idle",
    smsOrderId: null,
    smsNumber: null,
    totpSecret: "fixture-totp-secret",
    authAutomationAttempt: {
      requirements: { password: false, emailOtp: false, mfa: false },
      automatic: { password: false, emailOtp: false, mfa: false },
      manual: { password: false, emailOtp: false, mfa: false },
    },
    ...overrides,
  };
}

function createFixture(overrides = {}) {
  const calls = {
    mailPoll: 0, mailStop: 0, smsPoll: 0, smsRelease: 0, terminate: 0, persistenceSaves: 0,
  };
  const observer = createProtocolObserver({
    persistence: { saveMetadata: async () => { calls.persistenceSaves += 1; } },
    mail: {
      poll: async () => { calls.mailPoll += 1; },
      hasMailbox: (job) => Boolean(job.mailApiUrl || job.mailIntegration?.config?.url),
      stop: () => { calls.mailStop += 1; },
    },
    sms: {
      poll: () => { calls.smsPoll += 1; },
      release: () => { calls.smsRelease += 1; },
      stop: () => {},
      complete: () => {},
    },
    auxiliary: { loadTotp: async () => {} },
    onProxyRisk: async () => {},
    onRefreshInvalid: async () => {},
    onSubmit: async () => {},
    onTerminate: async () => { calls.terminate += 1; },
  });
  return { observer, calls, job: createJob(overrides) };
}

test("自动 TOTP 完成后邮箱验证码提示保持 email_otp 状态", () => {
  const { observer, job } = createFixture();
  observer.consume(job, [
    "[mfa] TOTP 2FA challenge reached.",
    "[mfa] Generated a 6-digit code from the configured 2FA key.",
    "[login] Upstream requires email verification after the TOTP submission.",
    "[email-otp-requested-at] 2026-12-19T22:34:30.740Z",
    "[3/5] Email OTP page reached.",
    "Email OTP (r=resend, q=quit):",
  ].join("\n"));
  assert.equal(job.status, "email_otp");
  assert.equal(job.prompt, "请输入邮箱验证码");
  assert.equal(job.authAutomationAttempt.requirements.emailOtp, true);
  assert.equal(job.authAutomationAttempt.automatic.mfa, true);
});

test("邮箱提示跨 stdout 分块后仍进入 email_otp，且旧 MFA 不会覆盖", () => {
  const { observer, job } = createFixture();
  observer.consume(job, "[mfa] TOTP 2FA challenge reached.\n");
  observer.consume(job, "[mfa] Generated a 6-digit code from the configured 2FA key.\nEmail OTP (r=resend, q=quit");
  observer.consume(job, "):\n");
  assert.equal(job.status, "email_otp");
  assert.equal(job.prompt, "请输入邮箱验证码");
});

test("stderr 插入 stdout 半个提示时按独立流缓冲仍识别邮箱提示", () => {
  const { observer, job } = createFixture();
  observer.consume(job, "Email OTP (r=resend, q=quit", "stdout");
  observer.consume(job, "[diagnostic] helper output\n", "stderr");
  observer.consume(job, "):\n", "stdout");
  assert.equal(job.status, "email_otp");
  assert.equal(job.prompt, "请输入邮箱验证码");
});

test("同一批日志按最后交互事件推进到 finalizing", () => {
  const { observer, job } = createFixture();
  observer.consume(job, [
    "[mfa] TOTP 2FA challenge reached.",
    "[mfa] Generated a 6-digit code from the configured 2FA key.",
    "Email OTP (r=resend, q=quit):",
    "[5/5] Select workspace",
  ].join("\n"));
  assert.equal(job.status, "finalizing");
  assert.equal(job.prompt, "正在完成授权并生成文件");
});

test("旧手机号提示后出现邮箱提示时，邮箱状态优先且分块输入不回退", () => {
  const { observer, job } = createFixture();
  observer.consume(job, "Phone OTP (r=resend, p=change phone, q=quit):\n");
  observer.consume(job, "Email OTP (r=resend, q=quit");
  observer.consume(job, "):\n");
  assert.equal(job.status, "email_otp");
  observer.consume(job, "普通日志，不包含新的交互提示\n");
  assert.equal(job.status, "email_otp");
});

test("手动 MFA 提示仍进入 mfa_otp", () => {
  const { observer, job } = createFixture({ totpSecret: "" });
  observer.consume(job, "[mfa] TOTP 2FA challenge reached.\n2FA OTP (6 digits, q=quit):");
  assert.equal(job.status, "mfa_otp");
  assert.equal(job.prompt, "请输入 6 位 2FA 验证码");
});

test("固定交互提示在每个拆分位置和无换行输入下都能识别", () => {
  const cases = [
    ["Email OTP (r=resend, q=quit):", "email_otp", "请输入邮箱验证码"],
    ["Password (q=quit):", "password", "请输入账号密码"],
    ["2FA OTP (6 digits, q=quit):", "mfa_otp", "请输入 6 位 2FA 验证码"],
    ["2FA setup OTP (6 digits, q=quit):", "totp_setup_otp", "请将密钥添加到验证器后输入当前 6 位验证码"],
    ["Phone number, E.164 format (p=quit):", "phone", "请输入需要绑定的手机号"],
    [
      "Phone OTP (r=resend, p=change phone, q=quit):",
      "phone_otp",
      "请输入手机短信验证码",
    ],
  ];
  for (const [prompt, status, expectedPrompt] of cases) {
    for (let split = 1; split < prompt.length; split += 1) {
      const { observer, job } = createFixture({ totpSecret: "" });
      observer.consume(job, prompt.slice(0, split), "stdout");
      observer.consume(job, prompt.slice(split), "stdout");
      assert.equal(job.status, status, `${prompt} split=${split}`);
      assert.equal(job.prompt, expectedPrompt, `${prompt} split=${split}`);
    }
    const { observer, job } = createFixture({ totpSecret: "" });
    observer.consume(job, prompt, "stdout");
    assert.equal(job.status, status, `${prompt} without newline`);
    assert.equal(job.prompt, expectedPrompt, `${prompt} without newline`);
  }
});

test("新邮箱或手机提示后的普通日志不会重复触发收码轮询", () => {
  const mail = createFixture({
    mailApiUrl: "https://mail.fixture.test",
  });
  mail.observer.consume(mail.job, "Email OTP (r=resend, q=quit):");
  assert.equal(mail.job.prompt, "正在自动获取邮箱验证码");
  assert.match(mail.job.logs, /检测到已保存取件地址，开始自动获取本次新邮箱验证码/);
  const mailPolls = mail.calls.mailPoll;
  mail.observer.consume(mail.job, "普通 stdout 日志 1\n普通 stdout 日志 2\n");
  assert.equal(mail.calls.mailPoll, mailPolls);

  const sms = createFixture({
    smsOrderId: "order-1",
    smsNumber: "+10000000000",
    currentPhone: "+10000000000",
  });
  sms.observer.consume(sms.job, "Phone OTP (r=resend, p=change phone, q=quit):");
  const smsPolls = sms.calls.smsPoll;
  sms.observer.consume(sms.job, "普通 stderr 诊断 1\n普通 stderr 诊断 2\n", "stderr");
  assert.equal(sms.calls.smsPoll, smsPolls);
});

test("固定邮件集成提供 URL 时，即使任务没有单独 mailApiUrl 也自动轮询", () => {
  const { observer, job, calls } = createFixture({
    mailApiUrl: null,
    mailIntegration: {
      source: "personal",
      config: { method: "GET", url: "https://mail.fixture.test/inbox", headers: {} },
    },
  });
  observer.consume(job, "Email OTP (r=resend, q=quit):");
  assert.equal(job.status, "email_otp");
  assert.equal(job.prompt, "正在自动获取邮箱验证码");
  assert.equal(calls.mailPoll, 1);
});

test("手动清空 parserTail 会丢弃旧的未完成半提示", () => {
  const { observer, job } = createFixture();
  observer.consume(job, "Email OTP (r=resend, q=quit", "stdout");
  assert.notEqual(job.parserTail, "");
  job.parserTail = "";
  observer.consume(job, "):", "stdout");
  assert.equal(job.status, "starting");
  observer.consume(job, "Email OTP (r=resend, q=quit):", "stdout");
  assert.equal(job.status, "email_otp");
});

test("不同 job 与 stdout/stderr 的未完成记录互不串联", () => {
  const first = createFixture();
  const second = createFixture();
  first.observer.consume(first.job, "Email OTP (r=resend, q=quit", "stdout");
  second.observer.consume(second.job, "Phone OTP (r=resend, p=change phone, q=quit):", "stdout");
  assert.equal(second.job.status, "phone_otp");
  first.observer.consume(first.job, "):", "stderr");
  assert.equal(first.job.status, "starting");
  first.observer.consume(first.job, "):", "stdout");
  assert.equal(first.job.status, "email_otp");
  assert.equal(second.job.status, "phone_otp");
});

test("邮箱验证码错误提示只影响紧随其后的输入，重发后不残留错误文案", () => {
  const { observer, job } = createFixture();
  observer.consume(job, "[email-otp-rejected]\nEmail OTP (r=resend, q=quit):");
  assert.equal(job.status, "email_otp");
  assert.equal(job.prompt, "邮箱验证码错误，请重新输入或重新发送");
  assert.equal(job.emailOtpRejected, true);
  observer.consume(job, "Email OTP (r=resend, q=quit):");
  assert.equal(job.status, "email_otp");
  assert.equal(job.prompt, "请输入邮箱验证码");
  assert.equal(job.emailOtpRejected, false);
});

test("手机验证码失败后新的输入提示保留 phoneError", () => {
  const { observer, job } = createFixture({
    currentPhone: "+10000000000",
  });
  observer.consume(job, "[warn] Phone OTP validation failed: expired\n");
  const phoneError = job.phoneError;
  assert.match(phoneError, /过期/);
  observer.consume(job, "Phone OTP (r=resend, p=change phone, q=quit):");
  assert.equal(job.status, "phone_otp");
  assert.equal(job.phoneError, phoneError);
  assert.match(job.prompt, /重新输入发送至/);
});

test("flush 会消费未换行 error，且重复 flush 不重复处理", async () => {
  const { observer, job, calls } = createFixture();
  observer.consume(job, "[error] fixture protocol failure");
  assert.equal(job.status, "starting");
  observer.flush(job);
  assert.equal(job.status, "failed");
  assert.equal(job.lastError, "fixture protocol failure");
  assert.equal(job.parserTail, "");
  await new Promise((resolve) => setImmediate(resolve));
  const saves = calls.persistenceSaves;
  assert.equal(calls.terminate, 1);
  observer.flush(job);
  assert.equal(job.status, "failed");
  assert.equal(calls.persistenceSaves, saves);
  assert.equal(calls.terminate, 1);
  assert.equal((job.logs.match(/fixture protocol failure/g) || []).length, 1);
});

test("上游账号已删除或停用 error 失败终态保留原文、阻止自动修复并只终止一次", async () => {
  const { observer, job, calls } = createFixture();
  const upstream = "You do not have an account because it has been deleted or deactivated. "
    + "If you believe this was an error, please contact us through our help center at help.openai.com.";

  observer.consume(job, `[error] ${upstream}\n`);
  assert.equal(job.status, "failed");
  assert.equal(job.lastError, upstream);
  assert.equal(job.autoRepairBlocked, true);
  assert.equal(job.autoRepairBlockedReason, upstream);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.terminate, 1);

  observer.consume(job, "Email OTP (r=resend, q=quit):\n");
  observer.consume(job, `[error] a later duplicate error\n`);
  assert.equal(job.status, "failed");
  assert.equal(job.lastError, upstream);
  assert.equal(job.autoRepairBlockedReason, upstream);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.terminate, 1);
});

test("终态 job 不消费迟到的邮箱/短信提示，也不触发轮询", () => {
  const mail = createFixture({
    status: "completed",
    mailApiUrl: "https://mail.fixture.test",
  });
  mail.observer.consume(mail.job, "Email OTP (r=resend, q=quit):");
  assert.equal(mail.job.status, "completed");
  assert.equal(mail.calls.mailPoll, 0);

  const sms = createFixture({
    status: "completed",
    smsOrderId: "order-1",
    smsNumber: "+10000000000",
    currentPhone: "+10000000000",
  });
  sms.observer.consume(sms.job, "Phone OTP (r=resend, p=change phone, q=quit):");
  assert.equal(sms.job.status, "completed");
  assert.equal(sms.calls.smsPoll, 0);
});

test("终态 job flush 未完成的旧半提示时不触发副作用", () => {
  const { observer, job, calls } = createFixture({
    mailApiUrl: "https://mail.fixture.test",
  });
  observer.consume(job, "Email OTP (r=resend, q=quit");
  job.status = "completed";
  observer.flush(job);
  assert.equal(job.status, "completed");
  assert.equal(calls.mailPoll, 0);
  assert.equal(job.parserTail, "");
});

test("新手机号挑战清除旧手机验证码错误标志", () => {
  const { observer, job } = createFixture({
    currentPhone: "+10000000000",
  });
  observer.consume(job, "[warn] Phone OTP validation failed: expired\n");
  assert.match(job.phoneError, /过期/);
  observer.consume(job, "Phone number, E.164 format (p=quit):");
  observer.consume(job, "Phone OTP (r=resend, p=change phone, q=quit):");
  assert.equal(job.status, "phone_otp");
  assert.equal(job.phoneError, null);
  assert.equal(job.prompt, "短信验证码已发送至 +10000000000");
});

test("auth-expired 清除旧邮箱验证码错误标志", () => {
  const { observer, job } = createFixture();
  observer.consume(job, "[email-otp-rejected]\nEmail OTP (r=resend, q=quit):");
  assert.match(job.prompt, /错误/);
  observer.consume(job, "[auth-expired]\nEmail OTP (r=resend, q=quit):");
  assert.equal(job.status, "email_otp");
  assert.equal(job.prompt, "请输入邮箱验证码");
});
