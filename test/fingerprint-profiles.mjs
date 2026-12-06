import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_FINGERPRINT_SETTINGS,
  buildFingerprintProfileRows,
  normalizeFingerprintSettings,
  selectFingerprintProfile,
  validateFingerprintSettings,
} from "../src/fingerprint-profiles.mjs";

const supported = ["chrome144", "chrome146", "chrome145", "chrome145_android", "firefox146"];

test("规范化固定/随机模式和停用列表", () => {
  assert.deepEqual(normalizeFingerprintSettings({
    mode: "RANDOM",
    fixedProfile: "Chrome145",
    disabledProfiles: ["chrome144", "CHROME144", " chrome146 "],
  }), {
    mode: "random",
    fixedProfile: "chrome145",
    disabledProfiles: ["chrome146", "chrome144"],
  });
  assert.deepEqual(DEFAULT_FINGERPRINT_SETTINGS, {
    mode: "fixed",
    fixedProfile: "chrome146",
    disabledProfiles: [],
  });
});

test("只接受桌面 Chrome，固定 Profile 必须受支持", () => {
  assert.equal(validateFingerprintSettings(DEFAULT_FINGERPRINT_SETTINGS, supported).fixedProfile, "chrome146");
  assert.throws(
    () => validateFingerprintSettings({ mode: "fixed", fixedProfile: "firefox146" }, supported),
    (error) => error.code === "FINGERPRINT_CONFIG_INVALID" && error.status === 400,
  );
  assert.throws(
    () => validateFingerprintSettings({ mode: "fixed", fixedProfile: "chrome145_android" }, supported),
    (error) => error.code === "FINGERPRINT_CONFIG_INVALID",
  );
});

test("随机模式要求至少一个启用候选，且固定 Profile 不得被停用", () => {
  assert.throws(
    () => validateFingerprintSettings({
      mode: "random",
      disabledProfiles: ["chrome146", "chrome145", "chrome144"],
    }, supported),
    (error) => error.code === "FINGERPRINT_CONFIG_INVALID",
  );
  assert.throws(
    () => validateFingerprintSettings({
      mode: "random",
      fixedProfile: "chrome146",
      disabledProfiles: ["chrome146"],
    }, supported),
    (error) => error.code === "FINGERPRINT_CONFIG_INVALID",
  );
});

test("Profile Catalog 按数字版本排序并标记支持状态", () => {
  const rows = buildFingerprintProfileRows({
    settings: { mode: "fixed", fixedProfile: "chrome999", disabledProfiles: ["chrome144"] },
    supportedProfiles: supported,
  });
  assert.deepEqual(rows.map((row) => row.profile), ["chrome999", "chrome146", "chrome145", "chrome144"]);
  assert.equal(rows[1].latest, true);
  assert.equal(rows[1].enabled, true);
  assert.equal(rows[3].enabled, false);
  assert.equal(rows[0].supported, false);
});

test("固定模式不消费随机数，随机模式均匀选择启用 Profile", () => {
  let calls = 0;
  assert.equal(selectFingerprintProfile({
    settings: { mode: "fixed", fixedProfile: "chrome145" },
    supportedProfiles: supported,
    random: () => { calls += 1; return 0; },
  }), "chrome145");
  assert.equal(calls, 0);

  assert.equal(selectFingerprintProfile({
    settings: { mode: "random", fixedProfile: "chrome145", disabledProfiles: ["chrome146"] },
    supportedProfiles: supported,
    random: () => 0.99,
  }), "chrome144");
});
