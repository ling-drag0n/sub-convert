import assert from "node:assert/strict";
import test from "node:test";

import {
  NATIVE_OAUTH_FORMAT,
  NATIVE_WEB_FORMAT,
  canExportReloginResult,
  exportReloginResult,
  exportReloginResults,
  reloginResultFilename,
} from "../web/src/studio/domain/relogin-export.mjs";
import { startRelogin, validateReloginResult } from "../web/src/studio/api/relogin.mjs";
import { normalizeCredentialRecord, parseSessionCredentials } from "../web/src/studio/domain/credentials.mjs";
import { selectionCapabilities } from "../web/src/authorization-console/model/jobs.mjs";

const WEB_SESSION = {
  type: "chatgpt-web-session",
  version: 1,
  authorization_mode: "web",
  session: {
    user: { email: "web@example.test" },
    accessToken: "web-access-token",
    unknown_field: { preserved: true },
  },
  cookies: [{ name: "session-token.1", value: "fixture-cookie" }],
  credentials: { access_token: "web-access-token" },
  web: { callback: "https://chatgpt.com/api/auth/callback/openai" },
  workspaces: [{ id: "acct-web", name: "Personal" }],
};

test("Web Session 原始导出保留 session、cookies 和未知字段", () => {
  const result = {
    authorizationMode: "web",
    credential: { type: "web_session", access_token: "web-access-token" },
    webSession: WEB_SESSION,
  };
  assert.equal(canExportReloginResult(result, NATIVE_WEB_FORMAT), true);
  assert.equal(canExportReloginResult(result, NATIVE_OAUTH_FORMAT), false);
  assert.deepEqual(exportReloginResult(result, NATIVE_WEB_FORMAT), WEB_SESSION);
  assert.deepEqual(exportReloginResults([result], NATIVE_WEB_FORMAT), WEB_SESSION);
  assert.match(reloginResultFilename(result), /chatgpt-web-session\.relogin\.json$/);
});

test("Web 响应必须包含完整原始包，模式和真实 AT 一致", () => {
  const valid = {
    authorization_mode: "web",
    credential: { access_token: "web-access-token" },
    web_session: WEB_SESSION,
  };
  assert.equal(validateReloginResult(valid, "web"), valid);
  for (const edit of [
    (value) => { value.web_session = {}; },
    (value) => { value.web_session.type = "sub2api-data"; },
    (value) => { value.web_session.session = {}; },
    (value) => { delete value.web_session.cookies; },
    (value) => { value.web_session.session.accessToken = "other-account-token"; },
    (value) => { value.web_session.credentials.access_token = "other-account-token"; },
    (value) => { value.credential.refresh_token = "invented-refresh-token"; },
    (value) => { value.credential.id_token = "invented-id-token"; },
  ]) {
    const invalid = structuredClone(valid);
    edit(invalid);
    assert.throws(() => validateReloginResult(invalid, "web"), /完整 Web Session/);
  }
  assert.throws(() => validateReloginResult(valid, "oauth"), /授权方式不一致/);
  assert.throws(() => validateReloginResult({
    authorization_mode: "oauth", credential: { access_token: "AT" },
  }, "oauth"), /完整 OAuth 凭据/);
});

test("Web 原始包不进入 OAuth 格式转换，混合选择只允许 OAuth 转换", () => {
  assert.throws(() => normalizeCredentialRecord(WEB_SESSION), /Web Session/);
  const parsed = parseSessionCredentials(JSON.stringify({
    type: "authorization-results",
    results: [WEB_SESSION],
  }));
  assert.equal(parsed.records.length, 0);
  assert.match(parsed.issues[0].reason, /Web Session/);
  const jobs = [
    { id: "web", authorizationMode: "web", resultAuthorizationMode: "web", canDownload: true },
    { id: "oauth", authorizationMode: "oauth", resultAuthorizationMode: "oauth", canDownload: true },
  ];
  const web = selectionCapabilities(jobs, new Set(["web"]));
  assert.equal(web.canDownload, true);
  assert.equal(web.canConvert, false);
  assert.equal(web.canUpload, false);
  const mixed = selectionCapabilities(jobs, new Set(["web", "oauth"]));
  assert.equal(mixed.canConvert, true);
  assert.equal(mixed.canUpload, true);
});

test("Web Session 不伪造 OAuth 令牌，也不进入 OAuth 格式转换", () => {
  const result = {
    authorizationMode: "web",
    credential: { type: "web_session", access_token: "web-access-token" },
    webSession: WEB_SESSION,
  };
  assert.equal(canExportReloginResult(result, "codex"), false);
  assert.throws(() => exportReloginResult(result, "codex"), /Web Session/);
});

test("Web 登录请求携带 authorization_mode，完成响应允许仅有 AT + web_session", async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({
      status: "completed",
      authorization_mode: "web",
      credential: { access_token: "web-access-token" },
      web_session: WEB_SESSION,
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const response = await startRelogin(
    { email: "web@example.test", authMode: "email_otp", inboxUrl: "https://mail.fixture.test/inbox" },
    { fetchImpl, authorizationMode: "web" },
  );
  assert.equal(requests[0].authorization_mode, "web");
  assert.equal(response.authorization_mode, "web");
  assert.equal(response.credential.refresh_token, undefined);
  assert.equal(response.credential.id_token, undefined);
  assert.deepEqual(response.web_session.cookies, WEB_SESSION.cookies);
});
