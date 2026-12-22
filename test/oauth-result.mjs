import assert from "node:assert/strict";
import test from "node:test";
import { validateOAuthResult } from "../src/oauth-result.mjs";

const email = "alice@example.test";
const credential = { email, access_token: "AT", refresh_token: "RT", id_token: "ID", account_id: "acct-alice" };
const token = (claims) => `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const accountId = "acct-alice";
const sessionIdA = "sid-session-a";
const sessionIdB = "sid-session-b";

const oauthAccount = ({
  credentialAccountId,
  credentialChatgptAccountId,
  accessTokenClaims = {},
  idTokenClaims = {},
} = {}) => {
  const credentials = {
    email,
    access_token: token({ email, ...accessTokenClaims }),
    refresh_token: "RT",
    id_token: token({ email, ...idTokenClaims }),
    ...(credentialAccountId !== undefined ? { account_id: credentialAccountId } : {}),
    ...(credentialChatgptAccountId !== undefined ? { chatgpt_account_id: credentialChatgptAccountId } : {}),
  };
  return { credentials };
};

test("OAuth 结果选择与任务邮箱匹配的账号，不回退到其他账号", () => {
  const other = { ...credential, email: "other@example.test" };
  assert.equal(validateOAuthResult({ accounts: [{ credentials: other }, { credentials: credential }] }, { email }).email, email);
  assert.throws(() => validateOAuthResult({ accounts: [{ credentials: other }] }, { email }), { code: "account_mismatch" });
});

test("指定账号 ID 时，缺失或不同的结果都被拒绝", () => {
  assert.throws(() => validateOAuthResult({ ...credential, account_id: undefined }, { email, accountId: "acct-alice" }), { code: "account_mismatch" });
  assert.throws(() => validateOAuthResult(credential, { email, accountId: "acct-other" }), { code: "account_mismatch" });
  assert.equal(validateOAuthResult(credential, { email, accountId: "acct-alice" }).account_id, "acct-alice");
});

test("JWT 与结果外层邮箱、账号 ID 不一致时不返回凭据", () => {
  assert.throws(() => validateOAuthResult({ ...credential, id_token: token({ email: "other@example.test" }) }, { email }), { code: "account_mismatch" });
  assert.throws(() => validateOAuthResult({
    ...credential,
    access_token: token({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-other" } }),
  }, { email }), { code: "account_mismatch" });
});

test("三项凭据必须为非空字符串；唯一匿名结果可绑定任务邮箱", () => {
  for (const access_token of [null, "", {}, []]) {
    assert.throws(() => validateOAuthResult({ ...credential, access_token }, { email }), { code: "incomplete_credentials" });
  }
  const anonymous = { ...credential, email: undefined, account_id: undefined };
  assert.equal(validateOAuthResult({ accounts: [{ credentials: anonymous }] }, { email }).email, email);
  assert.throws(() => validateOAuthResult({ accounts: [{ credentials: anonymous }, { credentials: anonymous }] }, { email }), { code: "account_mismatch" });
});

test("会话 sid 与真实账号 ID 不同仍按账号 ID 校验通过", () => {
  const result = validateOAuthResult(oauthAccount({
    credentialAccountId: accountId,
    accessTokenClaims: {
      sid: sessionIdA,
      "https://api.openai.com/auth": { account_id: accountId },
    },
    idTokenClaims: { "https://api.openai.com/auth": { account_id: accountId } },
  }), { email });
  assert.equal(result.account_id, accountId);
});

test("两个 token 的 sid 不同但真实账号 ID 相同仍通过", () => {
  const result = validateOAuthResult(oauthAccount({
    credentialAccountId: accountId,
    accessTokenClaims: {
      sid: sessionIdA,
      "https://api.openai.com/auth": { account_id: accountId },
    },
    idTokenClaims: {
      sid: sessionIdB,
      "https://api.openai.com/auth": { account_id: accountId },
    },
  }), { email });
  assert.equal(result.account_id, accountId);
});

test("仅有 sid 时不冒充账号 ID；指定 sid 作为账号 ID 仍被拒绝", () => {
  const document = oauthAccount({
    accessTokenClaims: { sid: sessionIdA },
    idTokenClaims: { sid: sessionIdB },
  });
  assert.equal(validateOAuthResult(document, { email }).account_id, undefined);
  assert.throws(
    () => validateOAuthResult(document, { email, accountId: sessionIdA }),
    { code: "account_mismatch" },
  );
});

test("凭据把 sid 误写成 account ID 时拒绝并报告内部账号冲突", () => {
  assert.throws(
    () => validateOAuthResult(oauthAccount({
      credentialChatgptAccountId: sessionIdA,
      accessTokenClaims: { "https://api.openai.com/auth": { account_id: accountId } },
      idTokenClaims: { "https://api.openai.com/auth": { account_id: accountId } },
    }), { email }),
    { code: "account_mismatch", message: "授权结果内部的账号 ID 不一致" },
  );
});

test("两个 token 的真实账号 ID 不同则拒绝并报告内部账号冲突", () => {
  assert.throws(
    () => validateOAuthResult(oauthAccount({
      accessTokenClaims: { "https://api.openai.com/auth": { account_id: "acct-token-a" } },
      idTokenClaims: { "https://api.openai.com/auth": { account_id: "acct-token-b" } },
    }), { email }),
    { code: "account_mismatch", message: "授权结果内部的账号 ID 不一致" },
  );
});

test("显式指定账号 ID 与真实账号 ID 不匹配时拒绝", () => {
  assert.throws(
    () => validateOAuthResult(oauthAccount({
      credentialAccountId: accountId,
      accessTokenClaims: { "https://api.openai.com/auth": { account_id: accountId } },
      idTokenClaims: { "https://api.openai.com/auth": { account_id: accountId } },
    }), { email, accountId: "acct-other" }),
    { code: "account_mismatch", message: "授权结果中的账号 ID 与指定账号不一致" },
  );
});
