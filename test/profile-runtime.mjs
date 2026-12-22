import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createAttemptIdentity } from "../src/environment-identity.mjs";
import { parseBrowserProfile } from "../src/browser-profile.mjs";

const require = createRequire(import.meta.url);
const { installRuntimeEnvironment } = require("../src/cloudflare-ctf/runtime-environment.cjs");

const RUNTIME_FACTS = {
  locale: "zh-CN",
  languages: ["zh-CN", "zh"],
  acceptLanguage: "zh-CN,zh;q=0.9",
  timezoneId: "Asia/Shanghai",
  screen: { width: 1920, height: 1080 },
  devicePixelRatio: 1,
  hardwareConcurrency: 8,
  deviceMemory: 8,
  colorDepth: 24,
  pixelDepth: 24,
};

function install(facts) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://auth.openai.com/create-account/password",
  });
  installRuntimeEnvironment(dom.window, { ...RUNTIME_FACTS, ...facts });
  return dom;
}

test("runtime only exposes userAgentData for Chromium identities", async () => {
  const safari = install({
    profile: "safari153",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.3 Safari/605.1.15",
    platform: "MacIntel",
    userAgentData: null,
  });
  assert.equal(safari.window.navigator.userAgentData, undefined);
  safari.window.close();

  const firefox = install({
    profile: "firefox147",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:147.0) Gecko/20100101 Firefox/147.0",
    platform: "MacIntel",
    userAgentData: null,
  });
  assert.equal(firefox.window.navigator.userAgentData, undefined);
  firefox.window.close();

  const edge = install({
    profile: "edge145",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0",
    platform: "MacIntel",
    secChUa: '"Chromium";v="145", "Microsoft Edge";v="145"',
    secChUaMobile: "?0",
    secChUaPlatform: '"macOS"',
    userAgentData: {
      brands: [
        { brand: "Chromium", version: "145" },
        { brand: "Microsoft Edge", version: "145" },
      ],
      mobile: false,
      platform: "macOS",
    },
  });
  assert.deepEqual(edge.window.navigator.userAgentData.brands, [
    { brand: "Chromium", version: "145" },
    { brand: "Microsoft Edge", version: "145" },
  ]);
  assert.equal(edge.window.navigator.userAgentData.platform, "macOS");
  edge.window.close();

  const android = install({
    profile: "chrome145_android",
    userAgent: "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    secChUa: '"Chromium";v="145", "Google Chrome";v="145"',
    secChUaMobile: "?1",
    secChUaPlatform: '"Android"',
    userAgentData: {
      brands: [
        { brand: "Chromium", version: "145" },
        { brand: "Google Chrome", version: "145" },
      ],
      mobile: true,
      platform: "Android",
    },
  });
  assert.equal(android.window.navigator.userAgentData.mobile, true);
  assert.equal(android.window.navigator.userAgentData.platform, "Android");
  android.window.close();
});

test("Sentinel validation keeps family, version, platform, and Edge brand strict", () => {
  const script = String.raw`
import importlib.util
import sys

spec = importlib.util.spec_from_file_location("sentinel_dynamic", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

base = {
    "locale": "zh-CN",
    "languages": ["zh-CN", "zh"],
    "acceptLanguage": "zh-CN,zh;q=0.9",
    "timezoneId": "Asia/Shanghai",
    "screen": {"width": 1920, "height": 1080},
    "devicePixelRatio": 1,
    "hardwareConcurrency": 8,
    "deviceMemory": 8,
    "colorDepth": 24,
    "pixelDepth": 24,
}
cases = [
    ("safari153", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.3 Safari/605.1.15", "MacIntel", {}),
    ("firefox147", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:147.0) Gecko/20100101 Firefox/147.0", "MacIntel", {}),
    ("edge145", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0", "MacIntel", {"secChUaPlatform": '"macOS"'}),
    ("chrome145_android", "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36", "Linux armv8l", {"secChUaPlatform": '"Android"'}),
    ("chrome151_macos", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36", "MacIntel", {"secChUaPlatform": '"macOS"'}),
]
for profile, user_agent, platform, hints in cases:
    identity = {**base, "profile": profile, "userAgent": user_agent, "platform": platform, **hints}
    if profile.startswith(("edge", "chrome")):
        identity["userAgentData"] = {
            "brands": [],
            "mobile": "_android" in profile,
            "platform": "Android" if "_android" in profile else "macOS",
        }
    checked = module.validate_browser_identity(identity, user_agent)
    assert checked["profile"] == profile
    data = module.runtime_user_agent_data(checked)
    if profile.startswith(("safari", "firefox")):
        assert data is None
    else:
        assert data is not None

bad_edge = {**base, "profile": "edge145", "userAgent": "Mozilla/5.0 Chrome/145.0.0.0 Safari/537.36", "platform": "MacIntel", "secChUaPlatform": '"macOS"'}
try:
    module.validate_browser_identity(bad_edge, bad_edge["userAgent"])
except module.TlsProfileMismatchError:
    pass
else:
    raise AssertionError("Edge must require an Edg version marker")

try:
    module.validate_browser_identity({**base, "profile": "safari15_3", "userAgent": cases[0][1], "platform": "MacIntel"}, cases[0][1])
except module.TlsProfileMismatchError:
    pass
else:
    raise AssertionError("deprecated Safari aliases must be rejected at the runtime boundary")
`;
  const python = process.platform === "win32" ? "python" : "python3";
  const result = spawnSync(
    python,
    ["-c", script, fileURLToPath(new URL("../src/cloudflare-ctf/sentinel_dynamic.py", import.meta.url))],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("已安装 curl_cffi 的全部具体 Profile 可贯通目录、身份、TLS 和运行时", () => {
  const python = process.platform === "win32" ? "python" : "python3";
  const workerPath = fileURLToPath(new URL("../src/tls_transport.py", import.meta.url));
  const catalog = spawnSync(python, ["-c", String.raw`
import importlib.util
import json
import sys
from typing import get_args
from curl_cffi.requests.impersonate import BrowserTypeLiteral

spec = importlib.util.spec_from_file_location("tls_worker", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
profiles = module.Worker().list_profiles()
expected = {
    module.canonical_profile(profile)
    for profile in get_args(BrowserTypeLiteral)
    if any(character.isdigit() for character in profile)
}
assert set(profiles) == expected, (profiles, expected)
print(json.dumps(profiles))
`, workerPath], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  assert.equal(catalog.status, 0, catalog.stderr || catalog.stdout);
  const profiles = JSON.parse(catalog.stdout);
  assert.ok(profiles.length > 0);
  const identities = profiles.map((profile) => {
    assert.ok(parseBrowserProfile(profile), `${profile} 未被身份模块识别`);
    const identity = createAttemptIdentity({ attemptId: `catalog-${profile}`, profile });
    const dom = install(identity);
    assert.equal(dom.window.navigator.userAgent, identity.userAgent);
    assert.equal(
      Boolean(dom.window.navigator.userAgentData),
      parseBrowserProfile(profile).chromium,
      `${profile} 运行时跨浏览器族`,
    );
    dom.window.close();
    return identity;
  });
  const validation = spawnSync(python, ["-c", String.raw`
import importlib.util
import json
import sys
from curl_cffi import Curl

spec = importlib.util.spec_from_file_location("tls_worker", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
from sentinel_dynamic import runtime_user_agent_data, validate_browser_identity

curl = Curl()
try:
    for identity in json.load(sys.stdin):
        profile = identity["profile"]
        assert curl.impersonate(profile) == 0, profile
        curl.reset()
        checked = validate_browser_identity(identity, identity["userAgent"])
        assert runtime_user_agent_data(checked) == identity["userAgentData"], profile
finally:
    curl.close()
`, workerPath], {
    input: JSON.stringify(identities),
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(validation.status, 0, validation.stderr || validation.stdout);
});
