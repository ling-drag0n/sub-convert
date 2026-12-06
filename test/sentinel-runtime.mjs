import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = await mkdtemp(path.join(tmpdir(), "sub-convert-sentinel-"));
const inputPath = path.join(root, "runtime.json");
const runtimePath = fileURLToPath(new URL("../src/cloudflare-ctf/sentinel_runtime.cjs", import.meta.url));
const userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

const sdkSource = `
  window.SentinelSDK = {
    async token(flow) {
      const fetchResponse = await window.fetch("https://sentinel.test/fetch", {
        method: "POST",
        body: "fetch-body",
        headers: {"x-runtime": "fetch"},
      });
      const xhrText = await new Promise((resolve) => {
        const xhr = new window.XMLHttpRequest();
        xhr.open("GET", "https://sentinel.test/xhr");
        xhr.onload = () => resolve(xhr.responseText);
        xhr.send();
      });
      return JSON.stringify({
        flow,
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        language: navigator.language,
        uaPlatform: navigator.userAgentData.platform,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        cookie: document.cookie,
        fetched: await fetchResponse.text(),
        xhr: xhrText,
      });
    },
    async sessionObserverToken(flow) {
      return JSON.stringify({flow, so: true});
    },
  };
`;

await writeFile(inputPath, JSON.stringify({
  url: "https://auth.openai.com/create-account/password",
  html: "<!doctype html><html><head></head><body></body></html>",
  userAgent,
  platform: "MacIntel",
  language: "zh-CN",
  languages: ["zh-CN", "zh"],
  timezoneId: "Asia/Shanghai",
  userAgentData: {
    brands: [{brand: "Chromium", version: "145"}],
    mobile: false,
    platform: "macOS",
  },
  cookies: {"oai-did": "fixture-device"},
  loaderUrl: "https://sentinel.test/loader.js",
  loaderSource: sdkSource,
  sdkUrl: "https://sentinel.test/sdk.js",
  sdkSource,
}), "utf8");

const child = spawn(process.execPath, [runtimePath, inputPath], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
child.stdout.setEncoding("utf8");
let stdoutBuffer = "";
const messages = [];
let wake;
child.stdout.on("data", (chunk) => {
  stdoutBuffer += chunk;
  for (;;) {
    const newline = stdoutBuffer.indexOf("\n");
    if (newline < 0) break;
    const line = stdoutBuffer.slice(0, newline).trim();
    stdoutBuffer = stdoutBuffer.slice(newline + 1);
    if (!line) continue;
    process.stderr.write(`[fixture-message] ${line}\n`);
    messages.push(JSON.parse(line));
    wake?.();
    wake = null;
  }
});
child.stderr.setEncoding("utf8");

async function nextMessage() {
  while (!messages.length) {
    await new Promise((resolve) => { wake = resolve; });
  }
  return messages.shift();
}

try {
  child.stdin.write(`${JSON.stringify({ type: "call", method: "token", flow: "fixture_flow" })}\n`);
  const requests = [];
  let result;
  while (!result) {
    const message = await nextMessage();
    if (message.type === "request") {
      requests.push(message.request);
      process.stderr.write(`[fixture-reply] ${message.request.id}\n`);
      child.stdin.write(`${JSON.stringify({
        id: message.request.id,
        status: 200,
        url: message.request.url,
        headers: {"content-type": "text/plain"},
        body: message.request.url.endsWith("/fetch") ? "fetch-ok" : "xhr-ok",
      })}\n`);
    } else if (message.type === "result") {
      result = message;
    }
  }

  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[1].method, "GET");
  const environment = JSON.parse(result.value);
  assert.equal(environment.flow, "fixture_flow");
  assert.equal(environment.userAgent, userAgent);
  assert.equal(environment.platform, "MacIntel");
  assert.equal(environment.language, "zh-CN");
  assert.equal(environment.uaPlatform, "macOS");
  assert.equal(environment.timezone, "Asia/Shanghai");
  assert.match(environment.cookie, /oai-did=fixture-device/);
  assert.equal(environment.fetched, "fetch-ok");
  assert.equal(environment.xhr, "xhr-ok");
  assert.deepEqual(result.errors, []);

  child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
  await new Promise((resolve, reject) => {
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`runtime exited with ${code}`)));
  });
  console.log("sentinel runtime fixture passed");
} finally {
  if (child.exitCode === null) child.kill();
  await rm(root, { recursive: true, force: true });
}
