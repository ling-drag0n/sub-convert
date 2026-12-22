import assert from "node:assert/strict";
import test from "node:test";
import { validateOAuthCallback, validateOAuthCheckpointContext } from "../src/oauth-transaction.mjs";

const redirectUri = "http://localhost:1455/auth/callback";
const expectedState = "fixture-state";
const validCallback = `${redirectUri}?code=fixture-code&state=${expectedState}`;

test("OAuth 回调严格匹配本次 state 和完整重定向目标", () => {
  assert.deepEqual(validateOAuthCallback(validCallback, { expectedState, redirectUri }), {
    code: "fixture-code", state: expectedState,
  });
  for (const callback of [
    "not-a-url",
    validCallback.replace("http:", "https:"),
    validCallback.replace("localhost", "127.0.0.1"),
    validCallback.replace(":1455", ":1555"),
    validCallback.replace("/auth/callback", "/other/callback"),
    validCallback.replace("localhost", "user:password@localhost"),
    `${validCallback}#fragment`,
    `${validCallback}&code=another-code`,
    `${redirectUri}?code=&state=${expectedState}`,
  ]) {
    assert.throws(() => validateOAuthCallback(callback, { expectedState, redirectUri }), {
      code: "OAUTH_CALLBACK_INVALID",
    });
  }
});

test("OAuth 拒绝缺失、重复或属于另一事务的 state", () => {
  for (const callback of [
    `${redirectUri}?code=fixture-code`,
    `${redirectUri}?code=fixture-code&state=another`,
    `${validCallback}&state=another`,
  ]) {
    assert.throws(() => validateOAuthCallback(callback, { expectedState, redirectUri }), {
      code: "OAUTH_STATE_MISMATCH",
    });
  }
  for (const state of ["", null, undefined]) {
    assert.throws(() => validateOAuthCallback(validCallback, { expectedState: state, redirectUri }), {
      code: "OAUTH_STATE_MISMATCH",
    });
  }
});

test("OAuth 错误回调不进入换票且不输出上游敏感文本", () => {
  assert.throws(() => validateOAuthCallback(
    `${redirectUri}?state=${expectedState}&error=access_denied&error_description=PRIVATE`,
    { expectedState, redirectUri },
  ), (error) => {
    assert.equal(error.code, "OAUTH_AUTHORIZATION_FAILED");
    assert.doesNotMatch(error.message, /PRIVATE|access_denied|fixture-state/);
    return true;
  });
});

test("自定义 redirect_uri 保持原始查询参数", () => {
  const custom = "https://client.example.test/oauth/callback?tenant=fixture";
  assert.equal(validateOAuthCallback(`${custom}&state=${expectedState}&code=fixture-code`, {
    expectedState, redirectUri: custom,
  }).code, "fixture-code");
  assert.throws(() => validateOAuthCallback(
    `${custom.replace("tenant=fixture", "tenant=another")}&state=${expectedState}&code=fixture-code`,
    { expectedState, redirectUri: custom },
  ), { code: "OAUTH_CALLBACK_INVALID" });
});

test("并行事务的回调不得互换", async () => {
  await Promise.all(Array.from({ length: 256 }, async (_, index) => {
    const state = `fixture-state-${index}`;
    const callback = `${redirectUri}?code=fixture-code-${index}&state=${state}`;
    assert.equal(validateOAuthCallback(callback, { expectedState: state, redirectUri }).code, `fixture-code-${index}`);
    assert.throws(() => validateOAuthCallback(callback, {
      expectedState: `fixture-state-${(index + 1) % 256}`, redirectUri,
    }), { code: "OAUTH_STATE_MISMATCH" });
  }));
});

test("checkpoint 绑定任务邮箱和认证端点", () => {
  const context = {
    email: "fixture@example.test",
    chatgptBase: "https://web.example.test",
    authBase: "https://auth.example.test",
  };
  const checkpoint = {
    email: "FIXTURE@example.test",
    chatgpt_base: `${context.chatgptBase}/`,
    auth_base: `${context.authBase}/`,
  };
  assert.doesNotThrow(() => validateOAuthCheckpointContext(checkpoint, context));
  assert.throws(() => validateOAuthCheckpointContext({ ...checkpoint, email: "another@example.test" }, context), {
    code: "CHECKPOINT_EMAIL_MISMATCH",
  });
  for (const email of ["", " ", null, undefined]) {
    assert.throws(() => validateOAuthCheckpointContext({ ...checkpoint, email }, { ...context, email: "" }), {
      code: "CHECKPOINT_EMAIL_INVALID",
    });
  }
  for (const key of ["chatgpt_base", "auth_base"]) {
    for (const value of [null, "", "https://other.example.test", `${checkpoint[key]}?query=value`]) {
      assert.throws(() => validateOAuthCheckpointContext({ ...checkpoint, [key]: value }, context), {
        code: "CHECKPOINT_BASE_MISMATCH",
      });
    }
  }
});
