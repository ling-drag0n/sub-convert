import assert from "node:assert/strict";
import test from "node:test";

import {
  clearCandidateSecrets,
  mergeLoginCandidates,
  parseReloginInput,
  serializeLoginCandidate,
} from "../web/src/studio/domain/relogin-input.mjs";
import { startRelogin } from "../web/src/studio/api/relogin.mjs";

const EMAIL = "alice@example.test";
const SECRET = "JBSWY3DPEHPK3PXP";
const INBOX = `https://icloud-api.top/s/ABC1234567890123/${EMAIL}`;

test("自动模式在密码、2FA 和备用收件箱同时存在时优先密码路线", () => {
  const parsed = parseReloginInput(JSON.stringify({
    email: EMAIL,
    password: "fixture-password",
    totp_secret: SECRET,
    inbox_url: INBOX,
  }));

  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].authMode, "password_2fa");
  assert.equal(parsed.candidates[0].password, "fixture-password");
  assert.equal(parsed.candidates[0].mfaSecret, SECRET);
  assert.equal(parsed.candidates[0].inboxUrl, INBOX);
});

test("自动模式支持密码、2FA、收件箱按邮箱----密码----2FA----收件箱顺序输入", () => {
  const parsed = parseReloginInput(
    `${EMAIL}----fixture-password----${SECRET}----${INBOX}`,
  );
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].authMode, "password_2fa");
  assert.equal(parsed.candidates[0].password, "fixture-password");
  assert.equal(parsed.candidates[0].mfaSecret, SECRET);
  assert.equal(parsed.candidates[0].inboxUrl, INBOX);
});

test("自动模式支持密码和收件箱按邮箱----密码----收件箱顺序输入", () => {
  const parsed = parseReloginInput(`${EMAIL}----fixture-password----${INBOX}`);
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].authMode, "password");
  assert.equal(parsed.candidates[0].password, "fixture-password");
  assert.equal(parsed.candidates[0].mfaSecret, "");
  assert.equal(parsed.candidates[0].inboxUrl, INBOX);
  assert.equal(serializeLoginCandidate(parsed.candidates[0]), `${EMAIL}----fixture-password----${INBOX}`);
});

test("自动模式支持邮箱和收件箱按邮箱----收件箱顺序输入", () => {
  const parsed = parseReloginInput(`${EMAIL}----${INBOX}`);
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].authMode, "email_otp");
  assert.equal(parsed.candidates[0].password, "");
  assert.equal(parsed.candidates[0].inboxUrl, INBOX);
});

test("收件箱链接完整保留邮箱末尾数字并支持 URL 编码", () => {
  const email = "alice987654@example.test";
  const inbox = `https://icloud-api.top/s/ABC1234567890123/${encodeURIComponent(email)}`;
  const parsed = parseReloginInput(`${email}----fixture-password----${inbox}`);

  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].email, email);
  assert.equal(parsed.candidates[0].inboxUrl, inbox);
  assert.equal(parsed.candidates[0].authMode, "password");
});

test("显式邮箱验证码模式保持邮箱路线，即使输入包含密码字段", () => {
  const parsed = parseReloginInput(JSON.stringify({
    email: EMAIL,
    auth_mode: "email_otp",
    password: "fixture-password",
    totp_secret: SECRET,
    inbox_url: INBOX,
  }));

  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates[0].authMode, "email_otp");
});

test("没有邮箱语义的通用验证码字段不擅自变成邮箱验证码", () => {
  const parsed = parseReloginInput(JSON.stringify({
    email: EMAIL,
    otp_code: "123456",
  }));
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates[0].authMode, "password_2fa");
  assert.equal(parsed.candidates[0].mfaCode, "123456");
  assert.equal(parsed.candidates[0].emailCode, "");
});

test("仅有 2FA 与收件箱但没有密码时，不误选需要密码的路线", () => {
  const parsed = parseReloginInput(JSON.stringify({
    email: EMAIL,
    totp_secret: SECRET,
    inbox_url: INBOX,
  }));
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates[0].authMode, "email_otp");
});

test("标签输入的密码和收件箱字段保留为密码优先及备用能力", () => {
  const parsed = parseReloginInput([
    `email: ${EMAIL}`,
    "password: fixture-password",
    `inbox_url: ${INBOX}`,
    "验证码: 123456",
  ].join("\n"));

  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].authMode, "password_2fa");
  assert.equal(parsed.candidates[0].mfaCode, "123456");
  assert.equal(parsed.candidates[0].inboxUrl, INBOX);
});

test("合并同一账号的邮箱候选和密码候选时保留收件箱并选择密码路线", () => {
  const emailCandidate = parseReloginInput(
    `${EMAIL}----${INBOX}`,
  ).candidates[0];
  const passwordCandidate = parseReloginInput(JSON.stringify({
    email: EMAIL,
    password: "fixture-password",
    totp_secret: SECRET,
  })).candidates[0];

  const [merged] = mergeLoginCandidates([emailCandidate], [passwordCandidate]);
  assert.equal(merged.authMode, "password_2fa");
  assert.equal(merged.password, "fixture-password");
  assert.equal(merged.mfaSecret, SECRET);
  assert.equal(merged.inboxUrl, INBOX);
});

test("分开的自动邮箱与密码记录合并，不把推断模式当成冲突配置", () => {
  const parsed = parseReloginInput(JSON.stringify([
    { email: EMAIL, inbox_url: INBOX },
    { email: EMAIL, password: "fixture-password", totp_secret: SECRET },
  ]));
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].authMode, "password_2fa");
  assert.equal(parsed.candidates[0].inboxUrl, INBOX);
});

test("显式邮箱模式在补入密码资料后仍保留用户选择", () => {
  const emailCandidate = parseReloginInput(JSON.stringify({
    email: EMAIL, auth_mode: "email_otp", inbox_url: INBOX,
  })).candidates[0];
  const passwordCandidate = parseReloginInput(JSON.stringify({
    email: EMAIL, password: "fixture-password", totp_secret: SECRET,
  })).candidates[0];
  const [merged] = mergeLoginCandidates([emailCandidate], [passwordCandidate]);
  assert.equal(merged.authMode, "email_otp");
  assert.equal(merged.authModeExplicit, true);
});

test("显式互相冲突的登录模式仍然拒绝，不靠合并顺序静默覆盖", () => {
  const parsed = parseReloginInput(JSON.stringify([
    { email: EMAIL, auth_mode: "email_otp", inbox_url: INBOX },
    { email: EMAIL, auth_mode: "password_2fa", password: "fixture-password", totp_secret: SECRET },
  ]));
  assert.equal(parsed.candidates.length, 0);
  assert.ok(parsed.issues.some((issue) => issue.reason.includes("冲突")));
});

test("密码候选重新渲染到输入框时不丢失备用收件箱", () => {
  const candidate = parseReloginInput(JSON.stringify({
    email: EMAIL,
    password: "fixture-password",
    totp_secret: SECRET,
    inbox_url: INBOX,
  })).candidates[0];

  const serialized = serializeLoginCandidate(candidate);
  const reparsed = parseReloginInput(serialized);
  assert.deepEqual(reparsed.issues, []);
  assert.equal(reparsed.candidates[0].authMode, "password_2fa");
  assert.equal(reparsed.candidates[0].mfaSecret, SECRET);
  assert.equal(reparsed.candidates[0].inboxUrl, INBOX);
});

test("授权后清理一次性凭据仍保留收件箱地址供下一次自动取码", () => {
  const candidate = {
    email: EMAIL,
    password: "fixture-password",
    mfaSecret: SECRET,
    mfaCode: "123456",
    emailCode: "654321",
    inboxUrl: INBOX,
  };
  const cleared = clearCandidateSecrets(candidate, { completed: true });
  assert.equal(cleared.password, "");
  assert.equal(cleared.mfaSecret, "");
  assert.equal(cleared.mfaCode, "");
  assert.equal(cleared.emailCode, "");
  assert.equal(cleared.inboxUrl, INBOX);
});

test("密码路线请求仍携带备用收件箱，显式邮箱路线不发送密码和 2FA", async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({
      credential: {
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        id_token: "fixture-id",
      },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const passwordCandidate = parseReloginInput(JSON.stringify({
    email: EMAIL,
    password: "fixture-password",
    totp_secret: SECRET,
    inbox_url: INBOX,
  })).candidates[0];
  await startRelogin(passwordCandidate, { fetchImpl });

  const passwordInboxCandidate = parseReloginInput(
    `${EMAIL}----fixture-password----${INBOX}`,
  ).candidates[0];
  await startRelogin(passwordInboxCandidate, { fetchImpl });

  const emailCandidate = parseReloginInput(JSON.stringify({
    email: EMAIL,
    auth_mode: "email_otp",
    password: "fixture-password",
    totp_secret: SECRET,
    inbox_url: INBOX,
  })).candidates[0];
  await startRelogin(emailCandidate, { fetchImpl });

  assert.equal(requests.length, 3);
  assert.equal(requests[0].auth_mode, "password_2fa");
  assert.equal(requests[0].password, "fixture-password");
  assert.equal(requests[0].mfa_secret, SECRET);
  assert.equal(requests[0].inbox_url, INBOX);
  assert.equal(requests[1].auth_mode, "password");
  assert.equal(requests[1].password, "fixture-password");
  assert.equal(requests[1].mfa_secret, undefined);
  assert.equal(requests[1].mfa_code, undefined);
  assert.equal(requests[1].inbox_url, INBOX);
  assert.equal(requests[2].auth_mode, "email_otp");
  assert.equal(requests[2].password, undefined);
  assert.equal(requests[2].mfa_secret, undefined);
  assert.equal(requests[2].mfa_code, undefined);
  assert.equal(requests[2].inbox_url, INBOX);
});
