import assert from "node:assert/strict";
import test from "node:test";

import {
  SESSION_FORMATS,
  convertSessionAccounts,
  parseSessionCredentials,
  parseSessionInput,
  sessionCredentialStatus,
  splitSessionAccounts,
} from "../web/src/studio/domain/credentials.mjs";
import {
  applyRefreshedCredential,
  buildRefreshRequest,
  canRefreshCredential,
} from "../web/src/studio/domain/refresh.mjs";
import { collectEmailTokens, serializeEmailTokens } from "../web/src/studio/domain/email-token.mjs";
import { exportMfaAccounts, parseMfaAccounts } from "../web/src/studio/domain/mfa.mjs";
import { lookupMfaCodes } from "../web/src/studio/api/mfa.mjs";
import { parseMfaEntry } from "../web/src/studio/domain/totp.mjs";
import { parseReloginInput } from "../web/src/studio/domain/relogin-input.mjs";
import { redactMessage } from "../web/src/studio/lib/input-text.mjs";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const OPENAI_EMAIL = "alice@example.test";
const OPENAI_ACCOUNT_ID = "acct-alice";
const OPENAI_USER_ID = "user-alice";
const ANTHROPIC_EMAIL = "claude@example.test";
const MFA_SECRET = "JBSWY3DPEHPK3PXP";

test("Sub2API 往返保留所选账号代理定义与显式 0/false 配置", () => {
  const proxies = [
    { proxy_key: "proxy-a", protocol: "socks5", host: "a.fixture.local", port: 1080 },
    { proxy_key: "proxy-b", protocol: "http", host: "b.fixture.local", port: 8080 },
  ];
  const input = {
    proxies,
    accounts: [
      { ...openAiRaw(), platform: "openai", type: "oauth", credentials: openAiRaw(), proxy_key: "proxy-a", priority: 0, rate_multiplier: 0, auto_pause_on_expired: false },
      { platform: "openai", type: "oauth", credentials: openAiRaw({ email: "bob@example.test", chatgpt_account_id: "acct-bob", id_token: openAiIdToken({ email: "bob@example.test", accountId: "acct-bob" }) }), proxy_key: "proxy-b" },
    ],
  };
  const parsed = parseSessionCredentials(JSON.stringify(input), "configured.json");
  assert.deepEqual(parsed.issues, []);
  const selected = convertSessionAccounts(parsed.records.slice(0, 1), "sub2api", NOW);
  assert.deepEqual(selected.proxies, [proxies[0]]);
  assert.equal(selected.accounts[0].proxy_key, "proxy-a");
  assert.equal(selected.accounts[0].priority, 0);
  assert.equal(selected.accounts[0].rate_multiplier, 0);
  assert.equal(selected.accounts[0].auto_pause_on_expired, false);
  const roundTrip = parseSessionCredentials(JSON.stringify(selected), "again.json");
  assert.deepEqual(convertSessionAccounts(roundTrip.records, "sub2api", NOW).proxies, selected.proxies);
});

test("MFA 页面尊重服务端 found:false，并拒绝短码和混合字母验证码", async () => {
  const entries = [
    { email: "declined@example.test", code: "123456", found: false },
    { email: "short@example.test", code: "12" },
    { email: "mixed@example.test", code: "abc123456" },
    { email: "valid@example.test", code: "123 456" },
  ];
  const results = await lookupMfaCodes(entries.map(({ email }) => email), {
    fetchImpl: async () => new Response(JSON.stringify({ results: entries }), {
      headers: { "content-type": "application/json" },
    }),
  });
  assert.deepEqual(results.map(({ found }) => found), [false, false, false, true]);
  assert.equal(results[3].code, "123456");
});

function jwt(payload) {
  return `fixture.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

function openAiIdToken({
  email = OPENAI_EMAIL,
  accountId = OPENAI_ACCOUNT_ID,
  userId = OPENAI_USER_ID,
  exp = 2_000_000_000,
} = {}) {
  return jwt({
    sub: userId,
    exp,
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_user_id: userId,
    },
    "https://api.openai.com/profile": {
      email,
    },
  });
}

function openAiRaw(overrides = {}) {
  return {
    email: OPENAI_EMAIL,
    access_token: "fixture-access-alice",
    refresh_token: "fixture-refresh-alice",
    id_token: openAiIdToken(),
    chatgpt_account_id: OPENAI_ACCOUNT_ID,
    client_id: "fixture-client-alice",
    scope: "openid profile",
    account_note: "fixture note",
    expires_at: "2033-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function recordsFrom(...rawRecords) {
  const parsed = parseSessionCredentials(JSON.stringify(rawRecords), "fixture.json");
  assert.deepEqual(parsed.issues, []);
  return parsed.records;
}

function openAiRecord(overrides = {}) {
  return recordsFrom(openAiRaw(overrides))[0];
}

function anthropicOauthRecord() {
  return recordsFrom({
    provider: "anthropic",
    type: "oauth",
    email: ANTHROPIC_EMAIL,
    access_token: "sk-ant-oat-fixture",
    expires_at: "2033-01-01T00:00:00.000Z",
  })[0];
}

function anthropicSessionRecord() {
  return recordsFrom({
    provider: "anthropic",
    type: "session-key",
    email: ANTHROPIC_EMAIL,
    sessionKey: "sk-ant-sid01-fixture",
  })[0];
}

function anthropicApiRecord() {
  return recordsFrom({
    provider: "anthropic",
    type: "apikey",
    email: ANTHROPIC_EMAIL,
    api_key: "sk-ant-api-fixture",
  })[0];
}

test("Session Studio 注册 12 种格式并输出各自原生结构", () => {
  assert.deepEqual(
    SESSION_FORMATS.map(({ value }) => value),
    [
      "sub2api",
      "claude-code",
      "claude-session",
      "anthropic-api",
      "cpa",
      "cockpit",
      "9router",
      "codex",
      "axonhub",
      "codexmanager",
      "session",
      "portable",
    ],
  );

  const openai = openAiRecord();
  const claudeOauth = anthropicOauthRecord();
  const claudeSession = anthropicSessionRecord();
  const claudeApi = anthropicApiRecord();

  const sub2api = convertSessionAccounts([openai, claudeApi], "sub2api", NOW);
  assert.equal(sub2api.accounts.length, 2);
  assert.equal(sub2api.accounts[0].platform, "openai");
  assert.equal(sub2api.accounts[0].credentials.access_token, "fixture-access-alice");
  assert.equal(sub2api.accounts[1].credentials.api_key, "sk-ant-api-fixture");

  const claudeCode = convertSessionAccounts([claudeOauth], "claude-code", NOW);
  assert.equal(claudeCode.claudeAiOauth.accessToken, "sk-ant-oat-fixture");
  assert.equal(claudeCode.claudeAiOauth.expiresAt, Date.parse("2033-01-01T00:00:00.000Z"));

  assert.deepEqual(
    convertSessionAccounts([claudeSession], "claude-session"),
    { sessionKey: "sk-ant-sid01-fixture" },
  );
  assert.deepEqual(
    convertSessionAccounts([claudeApi], "anthropic-api"),
    { ANTHROPIC_API_KEY: "sk-ant-api-fixture" },
  );

  const cpa = convertSessionAccounts([openai], "cpa", NOW);
  assert.equal(cpa.type, "codex");
  assert.equal(cpa.account_id, OPENAI_ACCOUNT_ID);
  assert.equal(cpa.access_token, "fixture-access-alice");
  assert.equal(cpa.refresh_token, "fixture-refresh-alice");

  const cockpit = convertSessionAccounts([openai], "cockpit", NOW);
  assert.equal(cockpit.type, "codex");
  assert.equal(cockpit.account_id, OPENAI_ACCOUNT_ID);
  assert.equal(cockpit.account_note, "fixture note");

  const router = convertSessionAccounts([openai], "9router", NOW);
  assert.equal(router.provider, "codex");
  assert.equal(router.authType, "oauth");
  assert.equal(router.providerSpecificData.chatgptAccountId, OPENAI_ACCOUNT_ID);

  const codex = convertSessionAccounts([openai], "codex", NOW);
  assert.equal(codex.auth_mode, "chatgpt");
  assert.equal(codex.OPENAI_API_KEY, null);
  assert.equal(codex.tokens.account_id, OPENAI_ACCOUNT_ID);
  assert.equal(codex.tokens.id_token, openai.idToken);

  const axonhub = convertSessionAccounts([openai], "axonhub", NOW);
  assert.equal(axonhub.auth_mode, "chatgpt");
  assert.equal(axonhub.tokens.access_token, "fixture-access-alice");
  assert.equal(axonhub.tokens.refresh_token, "fixture-refresh-alice");
  assert.equal(Object.hasOwn(axonhub, "axonhub_refresh_token_placeholder"), false);

  const manager = convertSessionAccounts([openai], "codexmanager", NOW);
  assert.equal(manager.tokens.account_id, OPENAI_ACCOUNT_ID);
  assert.equal(manager.meta.chatgpt_account_id, OPENAI_ACCOUNT_ID);
  assert.equal(manager.meta.label, OPENAI_EMAIL);

  const session = convertSessionAccounts([openai], "session", NOW);
  assert.equal(session.user.email, OPENAI_EMAIL);
  assert.equal(session.account.id, OPENAI_ACCOUNT_ID);
  assert.equal(session.accessToken, "fixture-access-alice");
  assert.equal(session.refreshToken, "fixture-refresh-alice");

  const portable = convertSessionAccounts([openai, claudeApi], "portable", NOW);
  assert.equal(portable.format, "session-studio-credentials");
  assert.equal(portable.accounts.length, 2);
  assert.equal(portable.accounts[0].credentials.access_token, "fixture-access-alice");
  assert.equal(portable.accounts[1].credentials.api_key, "sk-ant-api-fixture");
});

test("平台禁用规则拒绝不兼容目标格式", () => {
  const openai = openAiRecord();
  const claudeOauth = anthropicOauthRecord();
  const claudeSession = anthropicSessionRecord();
  const claudeApi = anthropicApiRecord();

  assert.throws(() => convertSessionAccounts([openai], "claude-code"), /Claude Code/);
  assert.throws(() => convertSessionAccounts([openai], "claude-session"), /Claude Session/);
  assert.throws(() => convertSessionAccounts([openai], "anthropic-api"), /Anthropic API/);
  assert.throws(() => convertSessionAccounts([claudeOauth], "cpa"), /CPA/);
  assert.throws(() => convertSessionAccounts([claudeSession], "sub2api"), /sub2api/);
  assert.throws(() => convertSessionAccounts([claudeApi], "codexmanager"), /Codex-Manager/);
});

test("Session 原生格式可以再次解析并保留账号关键字段", () => {
  const source = openAiRecord();
  const session = convertSessionAccounts([source], "session", NOW);
  const reparsed = parseSessionCredentials(JSON.stringify(session), "session.json");

  assert.deepEqual(reparsed.issues, []);
  assert.equal(reparsed.records.length, 1);
  assert.equal(reparsed.records[0].provider, "openai");
  assert.equal(reparsed.records[0].email, OPENAI_EMAIL);
  assert.equal(reparsed.records[0].accountId, OPENAI_ACCOUNT_ID);
  assert.equal(reparsed.records[0].accessToken, source.accessToken);
  assert.equal(reparsed.records[0].refreshToken, source.refreshToken);
  assert.equal(reparsed.records[0].clientId, source.clientId);
});

test("解析嵌套凭据文档时返回文档和值路径", () => {
  const parsed = parseSessionInput({
    wrapper: {
      credentials: {
        access_token: "nested-access",
        refresh_token: "nested-refresh",
      },
    },
  }, "nested.json");

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].sourceName, "nested.json");
  assert.equal(parsed[0].path, "$.wrapper");
  assert.equal(parsed[0].value.credentials.access_token, "nested-access");
});

test("拆分 size、parts 和边界遵循 Session Studio 的均衡规则", () => {
  const values = Array.from({ length: 7 }, (_, index) => index + 1);

  assert.deepEqual(
    splitSessionAccounts(values, 3, "size"),
    [[1, 2, 3], [4, 5, 6], [7]],
  );
  assert.deepEqual(
    splitSessionAccounts(values, 3, "parts"),
    [[1, 2, 3], [4, 5], [6, 7]],
  );
  assert.deepEqual(
    splitSessionAccounts(values, 99, "parts"),
    [[1], [2], [3], [4], [5], [6], [7]],
  );
  assert.deepEqual(splitSessionAccounts([], 3, "size"), []);
  assert.deepEqual(
    splitSessionAccounts(values, 0, "size"),
    [[1], [2], [3], [4], [5], [6], [7]],
  );
});

test("邮箱 RT/AT 收集去重，并严格序列化为三段分隔行", () => {
  const rows = collectEmailTokens([
    {
      email: OPENAI_EMAIL,
      refreshToken: "fixture-refresh-alice",
      accessToken: "fixture-access-alice",
    },
    {
      email: OPENAI_EMAIL,
      refresh_token: "fixture-refresh-alice",
      access_token: "fixture-access-alice",
    },
    {
      email: "bob@example.test",
      access_token: "fixture-access-bob",
    },
  ]);

  assert.deepEqual(rows, [
    { email: OPENAI_EMAIL, type: "rt", value: "fixture-refresh-alice" },
    { email: OPENAI_EMAIL, type: "at", value: "fixture-access-alice" },
    { email: "bob@example.test", type: "at", value: "fixture-access-bob" },
  ]);
  assert.equal(
    serializeEmailTokens(rows),
    [
      "alice@example.test---rt---fixture-refresh-alice",
      "alice@example.test---at---fixture-access-alice",
      "bob@example.test---at---fixture-access-bob",
    ].join("\n"),
  );
  assert.equal(
    serializeEmailTokens(rows, { masked: true }),
    [
      "alice@example.test---rt---****************",
      "alice@example.test---at---****************",
      "bob@example.test---at---****************",
    ].join("\n"),
  );
});

test("非严格重登文本支持标签、四段格式、收件箱 URL，并拒绝冲突账号", () => {
  const labeled = parseReloginInput(
    [
      "email: alice@example.test",
      "password: fixture-password",
      `totp_secret: ${MFA_SECRET}`,
    ].join("\n"),
  );
  assert.deepEqual(labeled.issues, []);
  assert.equal(labeled.candidates.length, 1);
  assert.equal(labeled.candidates[0].authMode, "password_2fa");
  assert.equal(labeled.candidates[0].mfaSecret, MFA_SECRET);

  const fourPart = parseReloginInput("alice@example.test----fixture-password----123456");
  assert.deepEqual(fourPart.issues, []);
  assert.equal(fourPart.candidates[0].mfaCode, "123456");
  assert.equal(fourPart.candidates[0].authMode, "password_2fa");

  const inbox = parseReloginInput(
    "bob@example.test----https://icloud-api.top/s/ABC1234567890123/bob@example.test",
  );
  assert.deepEqual(inbox.issues, []);
  assert.equal(inbox.candidates[0].authMode, "email_otp");
  assert.match(inbox.candidates[0].inboxUrl, /^https:\/\//);

  const conflict = parseReloginInput(JSON.stringify([
    { email: OPENAI_EMAIL, password: "first" },
    { email: OPENAI_EMAIL, password: "second" },
  ]));
  assert.equal(conflict.candidates.length, 0);
  assert.equal(conflict.issues.length, 1);
  assert.match(conflict.issues[0].reason, /冲突/);
});

test("MFA RFC 风格 otpauth 参数、JSON 导入导出和坏条目都可追踪", () => {
  const parsedEntry = parseMfaEntry(
    "otpauth://totp/Example%3Aalice%40example.test"
      + `?secret=${MFA_SECRET}&issuer=Example&algorithm=SHA256&digits=8&period=45`,
    3,
  );
  assert.equal(parsedEntry.sourceType, "otpauth");
  assert.equal(parsedEntry.secret, MFA_SECRET);
  assert.equal(parsedEntry.algorithm, "SHA256");
  assert.equal(parsedEntry.digits, 8);
  assert.equal(parsedEntry.period, 45);

  const exported = exportMfaAccounts([{
    platform: "Example",
    email: OPENAI_EMAIL,
    note: "fixture account",
    secret: MFA_SECRET,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
  }]);
  const imported = parseMfaAccounts(exported);
  assert.deepEqual(imported.issues, []);
  assert.equal(imported.accounts.length, 1);
  assert.equal(imported.accounts[0].email, OPENAI_EMAIL);
  assert.equal(imported.accounts[0].secret, MFA_SECRET);
  assert.equal(imported.accounts[0].algorithm, "SHA1");

  const malformed = parseMfaAccounts({
    schema: "session-studio.mfa-accounts.v1",
    accounts: [{ email: OPENAI_EMAIL, secret: "NOT-BASE32-0" }],
  });
  assert.equal(malformed.accounts.length, 0);
  assert.equal(malformed.issues.length, 1);
});

test("OpenAI 缺失 id_token 时会生成 syntheticIdToken，风险状态明确可观测", () => {
  const accessToken = openAiIdToken();
  const parsed = recordsFrom({
    email: OPENAI_EMAIL,
    access_token: accessToken,
    refresh_token: "fixture-refresh-alice",
    chatgpt_account_id: OPENAI_ACCOUNT_ID,
  })[0];

  assert.equal(parsed.inputIdToken, undefined);
  assert.equal(parsed.syntheticIdToken, true);
  assert.match(parsed.idToken, /\.synthetic$/);
  assert.equal(parsed.accountId, OPENAI_ACCOUNT_ID);
  assert.equal(parsed.email, OPENAI_EMAIL);
});

test("synthetic id token 只进入兼容旧格式，不污染原生 portable/session 凭据", () => {
  const source = openAiRecord({ id_token: undefined });
  assert.equal(source.syntheticIdToken, true);
  assert.match(source.idToken, /\.synthetic$/);
  assert.equal(source.inputIdToken, undefined);

  const cpa = convertSessionAccounts([source], "cpa", NOW);
  assert.equal(cpa.id_token, source.idToken);
  assert.equal(cpa.id_token_synthetic, true);

  const cockpit = convertSessionAccounts([source], "cockpit", NOW);
  assert.equal(cockpit.id_token, source.idToken);

  const codex = convertSessionAccounts([source], "codex", NOW);
  assert.equal(codex.tokens.id_token, source.idToken);

  const portable = convertSessionAccounts([source], "portable", NOW);
  assert.equal(portable.accounts[0].credentials.id_token, undefined);

  const manager = convertSessionAccounts([source], "codexmanager", NOW);
  assert.equal(manager.tokens.id_token, "");

  const session = convertSessionAccounts([source], "session", NOW);
  assert.equal(session.idToken, undefined);
});

test("AxonHub 对缺失 refresh token 使用占位符，并禁止伪装成可刷新账号", () => {
  const source = openAiRecord({ refresh_token: undefined });
  assert.equal(source.refreshToken, undefined);
  assert.equal(canRefreshCredential(source), false);
  assert.throws(
    () => buildRefreshRequest(source),
    (error) => error?.code === "not_refreshable",
  );

  const axonhub = convertSessionAccounts([source], "axonhub", NOW);
  assert.equal(axonhub.tokens.refresh_token, "__missing_refresh_token__");
  assert.equal(axonhub.axonhub_refresh_token_placeholder, true);
});

test("disabled、inactive 和占位 refresh token 账号都不会发起刷新", () => {
  const disabled = openAiRecord({ disabled: true });
  const inactive = openAiRecord({ isActive: false });
  const placeholder = openAiRecord({ refresh_token: "__missing_refresh_token__" });

  for (const account of [disabled, inactive, placeholder]) {
    assert.equal(canRefreshCredential(account), false);
    assert.throws(
      () => buildRefreshRequest(account),
      (error) => error?.code === "not_refreshable",
    );
  }
});

test("错误与导入文本中的敏感字段会被统一脱敏", () => {
  const message = [
    "access_token: fixture-access-secret",
    "refresh_token: fixture-refresh-secret",
    "Bearer fixture-bearer-secret",
    "otpauth://totp/Example:alice@example.test?secret=JBSWY3DPEHPK3PXP",
    "alice@example.test----fixture-password",
    "验证码 123456",
  ].join("\n");

  const redacted = redactMessage(message, [
    "fixture-access-secret",
    "fixture-refresh-secret",
    "fixture-password",
  ]);

  assert.equal(redacted.includes("fixture-access-secret"), false);
  assert.equal(redacted.includes("fixture-refresh-secret"), false);
  assert.equal(redacted.includes("fixture-bearer-secret"), false);
  assert.equal(redacted.includes("fixture-password"), false);
  assert.equal(redacted.includes("123456"), false);
  assert.equal(redacted.includes("otpauth://"), false);
});

test("刷新结果中的 OpenAI 身份不一致时拒绝替换原凭据", () => {
  const source = openAiRecord();
  const mismatchedIdToken = openAiIdToken({
    email: "mallory@example.test",
    accountId: "acct-mallory",
    userId: "user-mallory",
  });

  assert.throws(
    () => applyRefreshedCredential(
      source,
      {
        access_token: "fixture-access-mallory",
        id_token: mismatchedIdToken,
      },
      NOW,
    ),
    (error) => error?.code === "account_mismatch"
      && /其他 OpenAI 账号/.test(error.message),
  );

  const refreshed = applyRefreshedCredential(source, {
    access_token: "fixture-access-alice-new",
  }, NOW);
  assert.equal(refreshed.accessToken, "fixture-access-alice-new");
  assert.equal(refreshed.refreshToken, source.refreshToken);
  assert.equal(refreshed.idToken, source.idToken);
});

test("状态分类区分停用、可刷新、API Key 和未知凭据", () => {
  assert.equal(sessionCredentialStatus({ disabled: true }, NOW).value, "disabled");
  assert.equal(
    sessionCredentialStatus(openAiRecord(), NOW).value,
    "refreshable",
  );
  assert.equal(
    sessionCredentialStatus({ provider: "anthropic", accountType: "apikey", apiKey: "sk-ant-api" }, NOW).value,
    "credential",
  );
  assert.equal(sessionCredentialStatus({ accessToken: "fixture-access" }, NOW).value, "unknown");
});
