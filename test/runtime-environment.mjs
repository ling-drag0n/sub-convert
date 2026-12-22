import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { installRuntimeEnvironment } = require("../src/cloudflare-ctf/runtime-environment.cjs");

test("installs one browser identity across navigator, screen, and Intl", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://auth.openai.com/create-account/password",
  });
  const { window } = dom;
  installRuntimeEnvironment(window, {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36",
    platform: "Win32",
    locale: "en-US",
    languages: ["en-US", "en"],
    userAgentData: {
      brands: [
        { brand: "Chromium", version: "116" },
        { brand: "Google Chrome", version: "116" },
      ],
      mobile: false,
      platform: "Windows",
    },
    timezoneId: "America/New_York",
    screenWidth: 1536,
    screenHeight: 864,
    devicePixelRatio: 1.25,
    hardwareConcurrency: 12,
    deviceMemory: 16,
  });

  assert.equal(window.navigator.userAgent.includes("Chrome/116"), true);
  assert.equal(window.navigator.platform, "Win32");
  assert.deepEqual([...window.navigator.languages], ["en-US", "en"]);
  assert.deepEqual(window.navigator.userAgentData.brands, [
    { brand: "Chromium", version: "116" },
    { brand: "Google Chrome", version: "116" },
  ]);
  assert.equal(window.navigator.userAgentData.platform, "Windows");
  assert.equal(window.navigator.hardwareConcurrency, 12);
  assert.equal(window.navigator.deviceMemory, 16);
  assert.equal(window.screen.width, 1536);
  assert.equal(window.screen.height, 864);
  assert.equal(window.screen.colorDepth, 24);
  assert.equal(window.devicePixelRatio, 1.25);
  assert.equal(window.Intl.DateTimeFormat().resolvedOptions().timeZone, "America/New_York");
  assert.equal(
    window.Intl.DateTimeFormat("en-US", { timeZone: "UTC" }).resolvedOptions().timeZone,
    "UTC",
  );
  await window.navigator.userAgentData.getHighEntropyValues(["platformVersion"]);
  dom.window.close();
});
