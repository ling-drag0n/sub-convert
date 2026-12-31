import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSub2ApiConfig } from "../src/console/domain/sub2api-config.mjs";
import {
  buildSettingsPayload,
  buildSmsPriceSelection,
  changeSub2ApiTarget,
  countConfiguredSecrets,
  makeSettingsDraft,
} from "../web/src/admin/admin-model.mjs";

for (const proxyId of [0, 12]) {
  test(`已保存的 Sub2API 设置可往返编辑，代理 ID ${proxyId || "未指定"}`, () => {
    const saved = normalizeSub2ApiConfig({
      baseUrl: "https://sub2api.fixture",
      adminApiKey: "fixture-admin-key",
      groupIds: [1, 3],
      proxyId,
      concurrency: 8,
      loadFactor: 1,
      priority: 10,
      modelWhitelist: "model-one, model-two",
    });
    const draft = makeSettingsDraft({
      integrations: {
        sub2api: { ...saved, adminApiKey: { configured: true } },
        proxyUrl: { configured: true },
      },
    });
    assert.equal(draft.sub2apiProxyId, proxyId ? String(proxyId) : "");
    assert.equal(draft.sub2apiAdminKey, "");
    assert.equal(draft.sub2apiKeyConfigured, true);
    const payload = buildSettingsPayload(draft);
    assert.equal(Object.hasOwn(payload.integrations.sub2api, "adminApiKey"), false);
    assert.equal(Object.hasOwn(payload.integrations, "proxyUrl"), false);
    assert.deepEqual(
      normalizeSub2ApiConfig({ ...saved, ...payload.integrations.sub2api }),
      saved,
    );
  });
}

test("更换 Sub2API 目标时清理草稿中的密钥、号池、代理和巡检，原密钥需要重新填写或明确清除", () => {
  const draft = makeSettingsDraft({
    integrations: {
      sub2api: {
        baseUrl: "https://first.invalid/team", adminApiKey: { configured: true },
        groupIds: [1, 3], proxyId: 4, monitorEnabled: true,
      },
    },
  });
  const alias = changeSub2ApiTarget(draft, "https://FIRST.invalid:443/team///");
  assert.equal(countConfiguredSecrets(alias), 1);
  assert.equal(alias.sub2apiGroupIds, "1, 3");
  assert.equal(alias.sub2apiProxyId, "4");
  assert.equal(alias.sub2apiMonitorEnabled, true);
  assert.equal(Object.hasOwn(buildSettingsPayload(alias).integrations.sub2api, "adminApiKey"), false);

  const changed = changeSub2ApiTarget({ ...alias, sub2apiAdminKey: "unsaved-key" }, "https://first.invalid/other");
  assert.equal(countConfiguredSecrets(changed), 0);
  assert.equal(changed.sub2apiAdminKey, "");
  assert.equal(changed.sub2apiGroupIds, "");
  assert.equal(changed.sub2apiProxyId, "");
  assert.equal(changed.sub2apiMonitorEnabled, false);
  assert.throws(() => buildSettingsPayload(changed), /重新填写.*清除/);
  const replacement = buildSettingsPayload({ ...changed, sub2apiAdminKey: "new-key" });
  assert.equal(replacement.integrations.sub2api.adminApiKey, "new-key");
  const cleared = buildSettingsPayload({ ...changed, clearSub2apiKey: true });
  assert.equal(cleared.integrations.sub2api.adminApiKey, null);

  const empty = changeSub2ApiTarget(draft, "");
  assert.throws(() => buildSettingsPayload(empty), /重新填写.*清除/);
  assert.throws(() => buildSettingsPayload({ ...empty, sub2apiAdminKey: "orphan-key" }), /地址/);
  assert.equal(buildSettingsPayload({ ...empty, clearSub2apiKey: true }).integrations.sub2api.adminApiKey, null);
});

test("首次填写 Sub2API 目标允许只保存地址，下一次切换不携带暂存的密钥", () => {
  const initial = changeSub2ApiTarget(makeSettingsDraft(), "https://first.invalid");
  assert.equal(Object.hasOwn(buildSettingsPayload(initial).integrations.sub2api, "adminApiKey"), false);
  const changed = changeSub2ApiTarget({ ...initial, sub2apiAdminKey: "unsaved-key" }, "https://next.invalid");
  assert.equal(changed.sub2apiAdminKey, "");
  assert.equal(Object.hasOwn(buildSettingsPayload(changed).integrations.sub2api, "adminApiKey"), false);
});

test("清除已配置秘密必须由明确的清除操作提交", () => {
  const draft = makeSettingsDraft({
    integrations: {
      mail: { headers: { configured: true } },
      sms: { config: { configured: true } },
      sub2api: { adminApiKey: { configured: true } },
      proxyUrl: { configured: true },
    },
  });
  const untouched = buildSettingsPayload(draft).integrations;
  assert.equal(Object.hasOwn(untouched.mail, "headers"), false);
  assert.equal(Object.hasOwn(untouched.sms, "config"), false);
  assert.equal(Object.hasOwn(untouched.sub2api, "adminApiKey"), false);
  assert.equal(Object.hasOwn(untouched, "proxyUrl"), false);

  const cleared = buildSettingsPayload({
    ...draft,
    clearMailHeaders: true,
    clearSmsConfig: true,
    clearSub2apiKey: true,
    clearProxyUrl: true,
  }).integrations;
  assert.equal(cleared.mail.headers, null);
  assert.equal(cleared.sms.config, null);
  assert.equal(cleared.sub2api.adminApiKey, null);
  assert.equal(cleared.proxyUrl, null);
});

test("短信配置编辑保留公开路线且不回写配置标记或已隐藏的密钥", () => {
  const routes = [{ country: "1001", maxPrice: "0.2", priority: 1, enabled: true }];
  const draft = makeSettingsDraft({
    integrations: {
      sms: {
        providerId: "smsbower",
        config: { configured: true, apiKey: { configured: true }, service: "dr", routes },
      },
    },
  });
  assert.equal(draft.smsConfigured, true);
  assert.equal(draft.smsApiKey, "");
  const publicConfig = { service: "dr", routes };
  assert.deepEqual(JSON.parse(draft.smsConfig), publicConfig);
  assert.deepEqual(buildSettingsPayload(draft).integrations.sms.config, publicConfig);
  assert.deepEqual(
    buildSettingsPayload({ ...draft, smsApiKey: " fixture-replacement-key " }).integrations.sms.config,
    { ...publicConfig, apiKey: "fixture-replacement-key" },
  );
  assert.equal(buildSettingsPayload({ ...draft, clearSmsConfig: true }).integrations.sms.config, null);
});

test("短信价格查询使用尚未保存的密钥，留空时仅使用后台默认配置", () => {
  const draft = makeSettingsDraft();
  assert.deepEqual(buildSmsPriceSelection(draft), { source: "default" });
  assert.deepEqual(buildSmsPriceSelection({
    ...draft, smsApiKey: " fixture-new-key ", smsConfig: '{"service":"dr"}',
  }), {
    source: "personal",
    config: { providerId: "smsbower", config: { service: "dr", apiKey: "fixture-new-key" } },
  });
});

test("服务器代理池保存前会去重并统一为逐行文本", () => {
  const draft = makeSettingsDraft({
    integrations: {
      proxyUrl: null,
    },
  });
  const payload = buildSettingsPayload({
    ...draft,
    proxyUrl: [
      "http://user:pass@proxy-a.fixture:8080",
      "http://user:pass@proxy-a.fixture:8080",
      "socks5h://proxy-b.fixture:1080",
    ].join("\n"),
  });
  assert.equal(
    payload.integrations.proxyUrl,
    "http://user:pass@proxy-a.fixture:8080/\nsocks5h://proxy-b.fixture:1080",
  );
});

test("后台默认代理池开关默认关闭，并且提交始终携带 boolean", () => {
  const draft = makeSettingsDraft({ integrations: {} });
  assert.equal(draft.proxyEnabled, false);
  const disabled = buildSettingsPayload(draft);
  assert.equal(disabled.integrations.proxyEnabled, false);

  const enabled = buildSettingsPayload({
    ...draft,
    proxyEnabled: true,
    proxyUrl: "http://proxy.fixture:8080",
  });
  assert.equal(enabled.integrations.proxyEnabled, true);
  assert.equal(enabled.integrations.proxyUrl, "http://proxy.fixture:8080/");
});

test("禁用后台默认代理池不会清除已保存代理池", () => {
  const draft = makeSettingsDraft({
    integrations: {
      proxyEnabled: true,
      proxyUrl: { configured: true },
    },
  });
  const payload = buildSettingsPayload({ ...draft, proxyEnabled: false });
  assert.equal(payload.integrations.proxyEnabled, false);
  assert.equal(Object.hasOwn(payload.integrations, "proxyUrl"), false);
});

test("后台默认代理池可以启用但保持空配置，交由运行时阻止缺少代理的任务", () => {
  const draft = makeSettingsDraft({ integrations: {} });
  const payload = buildSettingsPayload({ ...draft, proxyEnabled: true });
  assert.equal(payload.integrations.proxyEnabled, true);
  assert.equal(Object.hasOwn(payload.integrations, "proxyUrl"), false);
});
