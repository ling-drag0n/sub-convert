import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalBrowserProfile,
  compareBrowserProfiles,
  isConcreteBrowserProfile,
  parseBrowserProfile,
} from "../src/browser-profile.mjs";
import { createAttemptIdentity } from "../src/environment-identity.mjs";

test("Safari 版本按命名规则解析，不依赖写死的版本表", () => {
  for (const [profile, version] of [
    ["safari153", [15, 3]],
    ["safari184_ios", [18, 4]],
    ["safari2601", [26, 0, 1]],
    ["safari270_ios", [27, 0]],
  ]) {
    assert.deepEqual(parseBrowserProfile(profile).version, version);
    assert.match(
      createAttemptIdentity({ attemptId: "version-fixture", profile }).userAgent,
      new RegExp(`Version/${version.join("\\.")}\\b`),
    );
  }
  assert.deepEqual(
    ["safari184_ios", "safari260", "safari2601", "safari153"].sort(compareBrowserProfiles),
    ["safari2601", "safari260", "safari184_ios", "safari153"],
  );
});

test("目录接受带版本的平台 Profile，拒绝无版本短别名", () => {
  const descriptor = parseBrowserProfile("chrome151_macos");
  assert.equal(descriptor.platform, "macos");
  assert.equal(descriptor.mobile, false);
  assert.equal(descriptor.chromium, true);
  assert.equal(isConcreteBrowserProfile("chrome151_macos"), true);
  assert.equal(
    createAttemptIdentity({ attemptId: "explicit-macos", profile: "chrome116_macos" }).platform,
    "MacIntel",
  );
  for (const profile of ["chrome", "safari", "safari_ios", "firefox", "auto"]) {
    assert.equal(isConcreteBrowserProfile(profile), false);
  }
  assert.equal(canonicalBrowserProfile("safari15_3"), "safari153");
  assert.equal(canonicalBrowserProfile("safari18_4_ios"), "safari184_ios");
});
