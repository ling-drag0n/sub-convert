import assert from "node:assert/strict";
import test from "node:test";
import { createIntegrationSettings, updateJobMailIntegration } from "../src/console/application/integration-settings.mjs";
import { createInputParser } from "../src/console/application/input-parser.mjs";
import { validMailUrl } from "../src/console/domain/mail-config.mjs";
import { assertJobMailIntegration } from "../src/console/domain/integration-policy.mjs";
import { LOGIN_TOTP_SECRET } from "../shared/auth-contract.mjs";

const defaults = () => ({
  integrations: {
    mail: { method: "POST", url: "https://default.test/mail", headers: { authorization: "default-mail-secret" } },
    sms: { providerId: "smsbower", config: { apiKey: "default-sms-secret", service: "dr", country: "1001", maxPrice: "0.42" } },
    sub2api: { baseUrl: "https://default.test", adminApiKey: "default-sub-secret" },
  },
});

const ADMIN = { kind: "admin", scope: "admin:admin" };
const KEY = { kind: "key", scope: "key:fixture" };

test("个人与默认配置整组选择，缺少个人密钥不会继承后台密钥", () => {
  const settings = defaults();
  const resolver = createIntegrationSettings({ getSettings: () => settings });
  const defaultMail = resolver.mail(undefined, ADMIN);
  const personalMail = resolver.mail({
    source: "personal", config: { method: "GET", url: "https://personal.test/mail" },
  }, KEY);
  assert.equal(defaultMail.config.headers.authorization, "default-mail-secret");
  assert.deepEqual(personalMail.config.headers, {});
  settings.integrations.mail.headers.authorization = "changed";
  assert.equal(defaultMail.config.headers.authorization, "default-mail-secret");
  assert.throws(() => resolver.sub2api({
    source: "personal", config: { baseUrl: "https://personal.test" },
  }, KEY), /API Key/);
  assert.throws(() => resolver.sms({
    source: "personal", config: { providerId: "smsbower", config: {} },
  }, KEY), /API Key/);
  assert.equal(resolver.sub2api({ source: "default", config: { baseUrl: "ignored.test" } }, ADMIN)
    .config.baseUrl, "https://default.test");
});

test("来源与个人配置类型严格校验；未知字段不进入短信供应商配置", () => {
  const resolver = createIntegrationSettings({ getSettings: defaults });
  for (const selection of [null, [], "personal", {}, { source: "admin" }, { source: "personal", config: [] }]) {
    assert.throws(() => resolver.mail(selection, KEY), { status: 400 });
  }
  const sms = resolver.sms({
    source: "personal", config: {
      providerId: "smsbower",
      config: { apiKey: "personal-sms-secret", apiBase: "http://127.0.0.1", country: "1001", maxPrice: "0.42" },
    },
  }, KEY);
  assert.equal(sms.providerId, "smsbower");
  assert.equal(sms.config.service, "dr");
  assert.equal(sms.config.apiBase, undefined);
  assert.throws(() => resolver.mail({ source: "personal", config: { url: "ftp://bad.test" } }, KEY), { status: 400 });
  assert.throws(() => resolver.sub2api({
    source: "personal", config: { baseUrl: "https://user:pass@bad.test", adminApiKey: "personal-key" },
  }, KEY), { status: 400 });
});

test("非管理员不能显式选择后台默认；省略配置按私有边界处理", () => {
  const resolver = createIntegrationSettings({ getSettings: defaults });
  for (const name of ["mail", "sms", "sub2api"]) {
    assert.throws(() => resolver[name]({ source: "default" }, KEY), {
      status: 403,
      code: "private_integration_forbidden",
    });
  }
  assert.equal(resolver.mail(undefined, KEY).source, "personal");
  assert.deepEqual(resolver.mail(undefined, KEY).config, {
    method: "GET", url: null, headers: {},
  });
  assert.throws(() => resolver.sms(undefined, KEY), { status: 409 });
  assert.throws(() => resolver.sub2api(undefined, KEY), { status: 400 });
  assert.equal(resolver.mail(undefined, ADMIN).source, "default");
  assert.equal(resolver.sms(undefined, ADMIN).source, "default");
  assert.equal(resolver.sub2api(undefined, ADMIN).source, "default");
});

test("运行时任务快照的邮件来源严格校验；缺失快照仍按个人空态", () => {
  assert.throws(() => assertJobMailIntegration({
    scope: "key:fixture",
    mailIntegration: { source: "legacy", config: {} },
  }), {
    status: 400,
    code: "invalid_integration_source",
  });
  assert.throws(() => assertJobMailIntegration({
    scope: "key:fixture",
    mailIntegration: { config: {} },
  }), {
    status: 400,
    code: "invalid_integration_source",
  });
  assert.doesNotThrow(() => assertJobMailIntegration({
    scope: "key:fixture",
  }));
  assert.doesNotThrow(() => assertJobMailIntegration({
    scope: "key:fixture",
    mailIntegration: { source: "personal", config: {} },
  }));
  assert.doesNotThrow(() => assertJobMailIntegration({
    scope: "admin:admin",
    mailIntegration: { source: "default", config: {} },
  }));
  assert.throws(() => assertJobMailIntegration({
    scope: "key:fixture",
    mailIntegration: { source: "default", config: {} },
  }), {
    status: 403,
    code: "private_integration_forbidden",
  });
});

test("新授权快照更新 URL 与凭据；不会将后台请求头带到个人配置", async () => {
  const resolver = createIntegrationSettings({ getSettings: defaults });
  const input = createInputParser({ validateMailApiUrl: validMailUrl, loginTotpSecret: LOGIN_TOTP_SECRET });
  const writes = [];
  const persistence = { saveCredentials: async (...args) => { writes.push(args); } };
  const job = {
    email: "fixture@example.test", scope: "key:fixture", proxyUrl: "http://proxy.test:8080",
    password: "fixture-password", totpSecret: "",
    mailApiUrl: "https://default.test/mail", mailRequestBody: "{\"id\":1}",
    mailIntegration: resolver.mail(undefined, ADMIN),
    mailSeenCandidateKeys: new Set(["old"]), mailCandidateCounts: new Map([["old", 1]]),
  };
  const snapshot = resolver.mail({
    source: "personal", config: { method: "POST", url: "https://personal.test/mail", headers: { "x-key": "personal-secret" } },
  }, KEY);
  assert.equal(await updateJobMailIntegration(job, snapshot, { input, persistence }), true);
  assert.equal(job.mailApiUrl, "https://personal.test/mail");
  assert.equal(job.mailIntegration.config.headers.authorization, undefined);
  assert.equal(job.mailSeenCandidateKeys.size, 0);
  assert.equal(writes[0][1].password, "fixture-password");
  assert.equal(writes[0][1].proxyUrl, "http://proxy.test:8080");
  assert.equal(await updateJobMailIntegration(job, snapshot, { input, persistence }), false);
  assert.equal(writes.length, 1);
});

test("配置更新写入失败不改变原任务邮件快照", async () => {
  const resolver = createIntegrationSettings({ getSettings: defaults });
  const snapshot = resolver.mail(undefined, ADMIN);
  const job = {
    scope: "key:fixture", email: "fixture@example.test", password: "", totpSecret: "",
    mailIntegration: snapshot, mailApiUrl: snapshot.config.url, mailRequestBody: "{}",
  };
  await assert.rejects(updateJobMailIntegration(job, resolver.mail({
    source: "personal", config: { method: "GET", url: "https://personal.test" },
  }, KEY), {
    input: createInputParser({ validateMailApiUrl: validMailUrl, loginTotpSecret: LOGIN_TOTP_SECRET }),
    persistence: { saveCredentials: async () => { throw new Error("fixture write failed"); } },
  }), /fixture write failed/);
  assert.equal(job.mailIntegration, snapshot);
  assert.equal(job.mailApiUrl, snapshot.config.url);
});

test("SIWC 重试忽略外部邮件集成并保留任务自己的取件地址", async () => {
  const resolver = createIntegrationSettings({ getSettings: defaults });
  const input = createInputParser({ validateMailApiUrl: validMailUrl, loginTotpSecret: LOGIN_TOTP_SECRET });
  const original = resolver.mail({
    source: "personal", config: { method: "GET", url: null, headers: {} },
  }, KEY);
  const replacement = resolver.mail(undefined, ADMIN);
  const writes = [];
  const job = {
    authorizationProfile: "siwc",
    scope: "key:fixture", email: "siwc-mail@example.test", password: "fixture-password", totpSecret: "",
    mailApiUrl: "https://icloud-api.top/s/TOKEN/siwc-mail%40example.test",
    mailRequestBody: "",
    mailIntegration: original,
    mailSeenCandidateKeys: new Set(["old"]), mailCandidateCounts: new Map([["old", 1]]),
  };

  assert.equal(await updateJobMailIntegration(job, replacement, {
    input, persistence: { saveCredentials: async (...args) => writes.push(args) },
  }), false);
  assert.equal(job.mailApiUrl, "https://icloud-api.top/s/TOKEN/siwc-mail%40example.test");
  assert.equal(job.mailRequestBody, "");
  assert.equal(job.mailIntegration, original);
  assert.equal(writes.length, 0);
});
