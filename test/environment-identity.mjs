import assert from "node:assert/strict";
import test from "node:test";

import { createAttemptIdentity } from "../src/environment-identity.mjs";

test("same Attempt produces one stable environment", () => {
  const first = createAttemptIdentity({
    attemptId: "attempt-001",
    profile: "chrome146",
  });
  const second = createAttemptIdentity({
    attemptId: "attempt-001",
    profile: "chrome146",
  });

  assert.deepEqual(second, first);
  assert.match(first.deviceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(first.languages[0], first.locale);
});

test("different Attempts receive different temporary device identities", () => {
  const first = createAttemptIdentity({ attemptId: "attempt-001", profile: "chrome146" });
  const second = createAttemptIdentity({ attemptId: "attempt-002", profile: "chrome146" });

  assert.notEqual(second.deviceId, first.deviceId);
});

test("profile and platform facts stay consistent", () => {
  const modern = createAttemptIdentity({ attemptId: "modern", profile: "chrome145" });
  assert.equal(modern.browserMajorVersion, 145);
  assert.equal(modern.platform, "MacIntel");
  assert.equal(modern.os, "macos");
  assert.match(modern.userAgent, /Chrome\/145\.0\.0\.0/);
  assert.equal(modern.secChUaPlatform, '"macOS"');

  const legacy = createAttemptIdentity({ attemptId: "legacy", profile: "chrome116" });
  assert.equal(legacy.platform, "Win32");
  assert.equal(legacy.os, "windows");
  assert.match(legacy.userAgent, /Windows NT 10\.0; Win64; x64/);
  assert.equal(legacy.secChUaPlatform, '"Windows"');
});

test("identity accepts explicit locale, language, and timezone facts", () => {
  const identity = createAttemptIdentity({
    attemptId: "regional",
    profile: "chrome146",
    locale: "en-US",
    languages: ["en-US", "en"],
    acceptLanguage: "en-US,en;q=0.9",
    timezoneId: "America/New_York",
  });

  assert.equal(identity.locale, "en-US");
  assert.deepEqual(identity.languages, ["en-US", "en"]);
  assert.equal(identity.acceptLanguage, "en-US,en;q=0.9");
  assert.equal(identity.timezoneId, "America/New_York");
  assert.ok(identity.screen.width > 0);
  assert.ok(identity.screen.height > 0);
  assert.ok(identity.hardwareConcurrency > 0);
  assert.ok(identity.deviceMemory > 0);
  assert.ok(identity.devicePixelRatio > 0);
});

test("profile and Attempt ID are explicit inputs", () => {
  assert.throws(
    () => createAttemptIdentity({ profile: "chrome146" }),
    (error) => error.code === "ENVIRONMENT_ATTEMPT_REQUIRED",
  );
  assert.throws(
    () => createAttemptIdentity({ attemptId: "attempt-001" }),
    (error) => error.code === "ENVIRONMENT_PROFILE_REQUIRED",
  );
  assert.throws(
    () => createAttemptIdentity({ attemptId: "attempt-001", profile: "firefox" }),
    (error) => error.code === "ENVIRONMENT_PROFILE_REQUIRED",
  );
});

test("Safari desktop and iOS identities use Safari facts without Chromium hints", () => {
  const desktop = createAttemptIdentity({ attemptId: "safari-desktop", profile: "safari153" });
  assert.equal(desktop.browser, "safari");
  assert.equal(desktop.browserMajorVersion, 15);
  assert.equal(desktop.platform, "MacIntel");
  assert.equal(desktop.os, "macos");
  assert.match(desktop.userAgent, /Version\/15\.3 Safari\/605\.1\.15/);
  assert.equal(desktop.secChUa, undefined);
  assert.equal(desktop.secChUaMobile, undefined);
  assert.equal(desktop.secChUaPlatform, undefined);
  assert.equal(desktop.userAgentData, null);

  const latest = createAttemptIdentity({ attemptId: "safari-latest", profile: "safari2601" });
  assert.match(latest.userAgent, /Version\/26\.0\.1 Safari\/605\.1\.15/);
  assert.equal(latest.platform, "MacIntel");

  const ios = createAttemptIdentity({ attemptId: "safari-ios", profile: "safari260_ios" });
  assert.equal(ios.platform, "iPhone");
  assert.equal(ios.os, "ios");
  assert.match(ios.userAgent, /iPhone OS 26_0.*Mobile\/15E148 Safari\/604\.1/);
  assert.equal(ios.secChUa, undefined);
  assert.equal(ios.screen.width, 390);
  assert.equal(ios.osVersion, "26.0.0");
});

test("Chrome Android identity includes mobile UA and Chromium mobile hints", () => {
  const android = createAttemptIdentity({
    attemptId: "chrome-android",
    profile: "chrome145_android",
  });
  assert.equal(android.platform, "Linux armv8l");
  assert.equal(android.os, "android");
  assert.match(android.userAgent, /Android 13; Pixel 7.*Chrome\/145\.0\.0\.0 Mobile Safari\/537\.36/);
  assert.equal(android.secChUaMobile, "?1");
  assert.equal(android.secChUaPlatform, '"Android"');
  assert.equal(android.userAgentData.mobile, true);
});
