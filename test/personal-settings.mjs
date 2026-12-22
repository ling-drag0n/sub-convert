import assert from "node:assert/strict";
import test from "node:test";
import {
  clearPersonalSettings, personalIntegration, personalSettingsKey, readPersonalSettings,
  subscribePersonalSettings, writePersonalSettings, hasPersonalConfig,
} from "../web/src/personal-settings.mjs";

function withStorage(t, overrides = {}) {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const target = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
    ...overrides,
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: target });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  return { values, target };
}

test("个人配置按工作区隔离，快照在未变化时保持引用稳定", (t) => {
  const { values } = withStorage(t);
  const mail = { source: "personal", config: { method: "POST", url: "https://mail.test", headers: { authorization: "fixture-a" } } };
  writePersonalSettings("key:a", { mail, proxyUrl: "http://proxy-a.test:8080" });
  writePersonalSettings("key:b", { proxyUrl: "http://proxy-b.test:8080" });
  assert.deepEqual(readPersonalSettings("key:a").mail, mail);
  assert.equal(readPersonalSettings("key:b").mail, undefined);
  assert.equal(readPersonalSettings("key:a").proxyUrl, "http://proxy-a.test:8080");
  assert.equal(readPersonalSettings("key:b").proxyUrl, "http://proxy-b.test:8080");
  assert.equal(readPersonalSettings("key:a"), readPersonalSettings("key:a"));
  assert.equal(values.size, 2);
  assert.notEqual(personalSettingsKey("key:a"), personalSettingsKey("key:b"));
  assert.deepEqual(readPersonalSettings("admin:admin"), {});
});

test("清除一个模块不删除其他本机配置，通知也按工作区隔离", (t) => {
  withStorage(t);
  const received = { a: 0, b: 0 };
  const unsubscribeA = subscribePersonalSettings("key:clear-a", () => { received.a += 1; });
  const unsubscribeB = subscribePersonalSettings("key:clear-b", () => { received.b += 1; });
  t.after(unsubscribeA);
  t.after(unsubscribeB);
  writePersonalSettings("key:clear-a", {
    mail: { source: "personal", config: { headers: { "x-key": "fixture" } } },
    sms: { source: "default" },
  });
  clearPersonalSettings("key:clear-a", "mail");
  assert.deepEqual(readPersonalSettings("key:clear-a"), { sms: { source: "default" } });
  assert.deepEqual(received, { a: 2, b: 0 });
  unsubscribeA();
  clearPersonalSettings("key:clear-a");
  assert.deepEqual(readPersonalSettings("key:clear-a"), {});
  assert.equal(received.a, 2);
});

test("个人配置缺省保持私有，只有显式 allowDefault 才能读取后台默认", () => {
  assert.deepEqual(personalIntegration({}, "mail"), {
    source: "personal", config: {},
  });
  assert.deepEqual(personalIntegration({}, "mail", { allowDefault: true }), {
    source: "default",
  });
  assert.deepEqual(personalIntegration({ mail: { source: "default" } }, "mail"), {
    source: "personal", config: {},
  });
  assert.deepEqual(personalIntegration(
    { mail: { source: "default" } },
    "mail",
    { allowDefault: true },
  ), { source: "default" });
  assert.deepEqual(personalIntegration({ mail: { source: "personal" } }, "mail"), {
    source: "personal", config: {},
  });
  assert.deepEqual(personalIntegration({ sms: { source: "invalid", config: {} } }, "sms"), {
    source: "personal", config: {},
  });
});

test("hasPersonalConfig 不把后台默认或空 personal marker 误认为个人配置", () => {
  const snapshot = {
    mail: { source: "default" },
    sms: { source: "personal", config: {} },
    sub2api: { source: "invalid", config: { baseUrl: "https://legacy.fixture" } },
    proxy: { source: "personal", config: { url: "http://proxy.fixture:8080" } },
  };
  assert.equal(hasPersonalConfig(snapshot, "mail"), false);
  assert.equal(hasPersonalConfig(snapshot, "sms"), false);
  assert.equal(hasPersonalConfig(snapshot, "sub2api"), false);
  assert.equal(hasPersonalConfig(snapshot, "proxy"), true);
});

test("本机写入失败明确报错，不发送保存通知、不修改原数据", (t) => {
  const { values } = withStorage(t, { setItem: () => { throw new Error("fixture storage full"); } });
  let notified = false;
  const unsubscribe = subscribePersonalSettings("key:storage-failed", () => { notified = true; });
  t.after(unsubscribe);
  assert.throws(() => writePersonalSettings("key:storage-failed", { mail: { source: "personal", config: {} } }), /本机存储不可用/);
  assert.equal(notified, false);
  assert.equal(values.size, 0);
});

test("浏览器禁止读取本机存储时页面仍可加载，保存会明确报错", (t) => {
  withStorage(t, {
    getItem: () => { throw new Error("fixture denied"); },
    setItem: () => { throw new Error("fixture denied"); },
  });
  assert.deepEqual(readPersonalSettings("key:blocked-storage"), {});
  assert.throws(() => writePersonalSettings("key:blocked-storage", { mail: {} }), /本机存储不可用/);
});
