import assert from "node:assert/strict";
import test from "node:test";
import { validateOAuthResult } from "../src/oauth-result.mjs";

const email = "alice@example.test";
const credential = { email, access_token: "AT", refresh_token: "RT", id_token: "ID", account_id: "acct-alice" };
const token = (claims) => `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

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
