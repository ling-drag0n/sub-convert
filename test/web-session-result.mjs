import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWebSessionResult,
  validateAuthorizationResult,
  validateWebSessionResult,
} from "../src/web-session-result.mjs";

const email = "web@example.test";
const accountId = "acct-web";
const token = (claims) => `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

function session(overrides = {}) {
  return {
    user: { name: "Web User", email },
    expires: "2099-01-01T00:00:00.000Z",
    accessToken: token({
      email,
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
    unknown_field: { preserved: true, nested: ["value"] },
    ...overrides,
  };
}

function result(overrides = {}) {
  return buildWebSessionResult({
    session: session(),
    cookies: [{
      name: "__Secure-next-auth.session-token",
      value: "fixture-cookie",
      domain: "chatgpt.com",
      path: "/",
      secure: true,
    }],
    web: { callbackUrl: "https://chatgpt.com/" },
    workspaces: [{ id: accountId, name: "Personal", kind: "organization" }],
    ...overrides,
  });
}

test("Web session 原始 JSON 的未知字段完整保留，不生成 OAuth RT/ID", () => {
  const document = result({
    credentials: {
      access_token: session().accessToken,
      refresh_token: "must-not-leak",
      id_token: "must-not-leak",
    },
  });
  assert.deepEqual(document.session.unknown_field, { preserved: true, nested: ["value"] });
  assert.equal(document.credentials.access_token, session().accessToken);
  assert.equal("refresh_token" in document.credentials, false);
  assert.equal("id_token" in document.credentials, false);
  assert.equal(document.type, "chatgpt-web-session");
  assert.equal(document.authorization_mode, "web");
});

test("空 session、缺少 AT、邮箱不一致、空间不一致均拒绝", () => {
  assert.throws(
    () => buildWebSessionResult({ session: {}, email }),
    { code: "empty_web_session" },
  );
  const missingToken = result();
  missingToken.session.accessToken = "";
  delete missingToken.credentials.access_token;
  assert.throws(() => validateWebSessionResult(missingToken, { email }), {
    code: "incomplete_web_credentials",
  });
  assert.throws(() => validateWebSessionResult(result(), { email: "other@example.test" }), {
    code: "account_mismatch",
  });
  assert.throws(() => validateWebSessionResult(result(), { email, accountId: "acct-other" }), {
    code: "account_mismatch",
  });
});

test("Web 校验不接受伪造外层 AT 或仅靠任务邮箱补齐身份", () => {
  const document = result();
  document.credentials.access_token = "outer-token";
  assert.throws(() => validateWebSessionResult(document, { email }), {
    code: "account_mismatch",
  });

  const noIdentity = result();
  noIdentity.session = { accessToken: "fixture-access-without-email" };
  noIdentity.credentials.access_token = "fixture-access-without-email";
  assert.throws(() => validateWebSessionResult(noIdentity, { email }), {
    code: "web_identity_missing",
  });
});

test("Web 模式只验证真实 AT，OAuth 模式仍然要求三项凭据", () => {
  const web = result();
  const validated = validateAuthorizationResult(web, {
    authorizationMode: "web",
    email,
    accountId,
  });
  assert.equal(validated.credentials.access_token, web.credentials.access_token);
  assert.equal(validated.credentials.refresh_token, undefined);
  assert.throws(() => validateAuthorizationResult({
    type: "sub2api-data",
    accounts: [{
      credentials: { email, access_token: "AT", id_token: "ID" },
    }],
  }, { authorizationMode: "oauth", email }), { code: "incomplete_credentials" });
});

test("定向 Web 授权必须使用原始 session 的空间证据，不混淆平台组织 ID", () => {
  const withoutAccount = result({
    session: { user: { email }, accessToken: "opaque-web-token", organization_id: "platform-org" },
  });
  withoutAccount.credentials.account_id = "forged-workspace";
  assert.throws(() => validateWebSessionResult(withoutAccount, {
    email, accountId: "forged-workspace",
  }), { code: "account_mismatch" });
  assert.throws(() => buildWebSessionResult({
    session: { user: { email }, accessToken: "opaque-web-token" },
    requestedWorkspaceId: "requested-is-not-evidence",
  }), { code: "account_mismatch" });

  const separateOrganization = result({
    session: session({ organization_id: "platform-org", workspace_id: accountId }),
  });
  assert.equal(validateWebSessionResult(separateOrganization, {
    email, accountId,
  }).credentials.account_id, accountId);
  assert.equal(separateOrganization.session.organization_id, "platform-org");
});

test("未知嵌套 token 不冒充 Web AT，嵌套业务信息保持完整", () => {
  assert.throws(() => buildWebSessionResult({
    session: { user: { email }, analytics: { token: "telemetry-not-an-access-token" } },
    email,
  }), { code: "incomplete_web_credentials" });
});

test("Session 凭据嵌套时保留真实账号与过期信息，不修改原响应", () => {
  const raw = {
    credentials: {
      email,
      access_token: "nested-web-at",
      account_id: accountId,
      workspace_id: "workspace-web",
      expires_at: "2099-01-02T00:00:00.000Z",
      provider_unknown: { keep: true },
    },
  };
  const original = structuredClone(raw);
  const document = buildWebSessionResult({ session: raw, email });
  assert.deepEqual(document.session, original);
  assert.deepEqual(raw, original);
  assert.equal(document.credentials.access_token, "nested-web-at");
  assert.equal(document.credentials.account_id, accountId);
  assert.equal(document.credentials.workspace_id, "workspace-web");
  assert.equal(document.credentials.expires_at, raw.credentials.expires_at);
});

test("Web 结果缺少模式、版本、元数据或外层 AT 时拒绝发布", () => {
  for (const field of ["authorization_mode", "version", "web", "workspaces", "credentials"]) {
    const document = result();
    delete document[field];
    assert.throws(() => validateWebSessionResult(document), { status: 502 });
  }
  const noOuterToken = result();
  delete noOuterToken.credentials.access_token;
  assert.throws(() => validateWebSessionResult(noOuterToken), { code: "incomplete_web_credentials" });
});

test("原始 Session 或外层多个受支持 AT 冲突时拒绝混合身份", () => {
  const raw = session({ credentials: { access_token: "different-web-at" } });
  assert.throws(() => buildWebSessionResult({ session: raw }), { code: "account_mismatch" });
  const document = result();
  document.tokens = { access_token: "different-web-at" };
  assert.throws(() => validateWebSessionResult(document), { code: "account_mismatch" });
});
