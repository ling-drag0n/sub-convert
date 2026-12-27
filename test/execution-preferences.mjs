import assert from "node:assert/strict";
import test from "node:test";
import {
  clampReloginConcurrency,
  DEFAULT_RELOGIN_CONCURRENCY,
  EXECUTION_PREFERENCES_STORAGE_KEY,
  readReloginConcurrencyPreference,
  writeReloginConcurrencyPreference
} from "../web/src/studio/lib/execution-preferences.mjs";

function storageWith(initial) {
  const values = new Map(initial ? [[EXECUTION_PREFERENCES_STORAGE_KEY, initial]] : []);
  return {
    values,
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); }
  };
}

test("并发偏好默认 5，保存后可恢复", () => {
  const storage = storageWith();
  assert.equal(DEFAULT_RELOGIN_CONCURRENCY, 5);
  assert.equal(readReloginConcurrencyPreference(storage), 5);
  assert.equal(writeReloginConcurrencyPreference(8, storage), true);
  assert.equal(readReloginConcurrencyPreference(storage), 8);
  assert.deepEqual(JSON.parse(storage.values.get(EXECUTION_PREFERENCES_STORAGE_KEY)), {
    version: 1,
    reloginConcurrency: 8
  });
});

test("非法记录和非法写入回退默认值，不写入账号敏感内容", () => {
  for (const value of [
    "not-json",
    JSON.stringify({ version: 1, reloginConcurrency: 0 }),
    JSON.stringify({ version: 1, reloginConcurrency: "1.5" }),
    JSON.stringify({ version: 1, reloginConcurrency: Number.MAX_SAFE_INTEGER + 1 }),
    JSON.stringify({ version: 1, email: "fixture@example.test", token: "secret" })
  ]) {
    assert.equal(readReloginConcurrencyPreference(storageWith(value)), 5);
  }
  const storage = storageWith();
  assert.equal(writeReloginConcurrencyPreference(0, storage), false);
  assert.equal(storage.values.size, 0);
});

test("localStorage 读写抛错时不阻断页面并回退默认值", () => {
  const failingRead = { getItem() { throw new Error("fixture read failure"); } };
  const failingWrite = { setItem() { throw new Error("fixture quota failure"); } };
  assert.equal(readReloginConcurrencyPreference(failingRead), 5);
  assert.equal(writeReloginConcurrencyPreference(6, failingWrite), false);
  assert.equal(writeReloginConcurrencyPreference(6, undefined), false);
});

test("执行并发按请求值与工作区上限取较小值", () => {
  assert.equal(clampReloginConcurrency(5, 2), 2);
  assert.equal(clampReloginConcurrency(2, 5), 2);
  assert.equal(clampReloginConcurrency(5, undefined), 5);
  assert.equal(clampReloginConcurrency("bad", 2), null);
});

