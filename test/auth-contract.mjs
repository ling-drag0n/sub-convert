import assert from "node:assert/strict";
import test from "node:test";
import { EMAIL_CODE, LOGIN_TOTP_SECRET, PHONE_CODE, PHONE_NUMBER } from "../shared/auth-contract.mjs";
import {
  normalizePhoneNumber,
  normalizePhoneVerificationCode,
  parseReloginInput,
} from "../web/src/studio/domain/relogin-input.mjs";
import { resumePhoneChallenge } from "../web/src/studio/api/relogin.mjs";

test("前后端共同接受较短 E.164 号码与 4–8 位手机验证码", () => {
  for (const phone of ["+1234567", "+14155552671", "+123456789012345"]) {
    assert.ok(PHONE_NUMBER.test(phone));
    assert.equal(normalizePhoneNumber(phone), phone);
  }
  for (const code of ["1234", "123456", "12345678"]) {
    assert.ok(PHONE_CODE.test(code));
    assert.equal(normalizePhoneVerificationCode(code), code);
  }
  for (const code of ["123", "123456789", "123abc"]) {
    assert.equal(normalizePhoneVerificationCode(code), "");
  }
  assert.equal(EMAIL_CODE.test("1234"), false);
});

test("前端识别的短、长 Base32 登录密钥符合服务端合同", () => {
  for (const secret of ["JBSWY3DP", "A".repeat(512)]) {
    const parsed = parseReloginInput(`alice@example.test----PASSWORD----${secret}`);
    assert.deepEqual(parsed.issues, []);
    assert.equal(parsed.candidates.length, 1);
    assert.ok(LOGIN_TOTP_SECRET.test(parsed.candidates[0].mfaSecret.replace(/=+$/, "")));
  }
});

test("手机续传请求实际发送 4 位验证码，不被邮箱的 6 位规则拦截", async () => {
  const requests = [];
  const response = await resumePhoneChallenge("fixture-challenge", "phone_otp", { phone_code: "1234" }, {
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({
        status: "completed",
        credential: { access_token: "AT", refresh_token: "RT", id_token: "ID" },
      }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(response.status, "completed");
  assert.equal(requests[0].body.phone_code, "1234");
  assert.equal(requests[0].body.challenge_type, "phone_otp");
});
