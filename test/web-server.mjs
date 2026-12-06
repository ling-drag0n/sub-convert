import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createWebServer } from "../src/web-server.mjs";

test("生产前端服务提供构建文件、SPA 回退和缓存策略", async () => {
  const fixture = await createFixture();
  const web = await createWebServer({ root: fixture.root, production: true });
  const server = http.createServer((req, res) => {
    web.handle(req, res, (error) => {
      if (!res.writableEnded) {
        res.writeHead(error.status || 500, { "content-type": "text/plain; charset=utf-8" });
        res.end(error.message);
      }
    });
  });
  await listen(server);

  try {
    const index = await request(server, "GET", "/");
    assert.equal(index.statusCode, 200);
    assert.match(index.headers["content-type"], /^text\/html/);
    assert.equal(index.headers["cache-control"], "no-cache");
    assert.match(index.body, /fixture-index/);

    const head = await request(server, "HEAD", "/assets/app-abcdef123456.js");
    assert.equal(head.statusCode, 200);
    assert.equal(head.body, "");
    assert.equal(head.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(Number(head.headers["content-length"]), Buffer.byteLength("console.log('asset');"));

    const asset = await request(server, "GET", "/assets/app-abcdef123456.js");
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.body, "console.log('asset');");

    const route = await request(server, "GET", "/workspace/account/settings");
    assert.equal(route.statusCode, 200);
    assert.match(route.body, /fixture-index/);

    const missingAsset = await request(server, "GET", "/assets/missing.js");
    assert.equal(missingAsset.statusCode, 404);

    const api = await request(server, "GET", "/api/status");
    assert.equal(api.statusCode, 404);
    assert.doesNotMatch(api.body, /fixture-index/);
  } finally {
    await close(server);
    await web.close();
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("生产前端服务拒绝编码路径穿越和外部符号链接", async (t) => {
  const fixture = await createFixture();
  const outside = path.join(path.dirname(fixture.root), "outside-secret.txt");
  await fs.writeFile(outside, "outside-secret", "utf8");
  const symlinkPath = path.join(fixture.root, "dist", "outside.txt");
  let symlinkCreated = false;
  try {
    await fs.symlink(outside, symlinkPath, "file");
    symlinkCreated = true;
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) throw error;
    t.diagnostic(`跳过符号链接断言：当前 Windows 环境不允许创建符号链接（${error.code}）`);
  }

  const web = await createWebServer({ root: fixture.root, production: true });
  const server = http.createServer((req, res) => {
    web.handle(req, res);
  });
  await listen(server);

  try {
    for (const requestPath of [
      "/%2e%2e/outside-secret.txt",
      "/%252e%252e/outside-secret.txt",
      "/..%5Coutside-secret.txt",
      "/C:/outside-secret.txt",
    ]) {
      const response = await request(server, "GET", requestPath);
      assert.equal(response.statusCode, 400, requestPath);
      assert.doesNotMatch(response.body, /outside-secret/);
    }
    if (symlinkCreated) {
      const symlinkResponse = await request(server, "GET", "/outside.txt");
      assert.equal(symlinkResponse.statusCode, 403);
      assert.doesNotMatch(symlinkResponse.body, /outside-secret/);
    }
  } finally {
    await close(server);
    await web.close();
    await fs.rm(fixture.root, { recursive: true, force: true });
    await fs.rm(outside, { force: true });
  }
});

test("生产模式缺少 dist/index.html 时启动失败并指出具体路径", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "web-server-missing-"));
  try {
    await assert.rejects(
      createWebServer({ root, production: true }),
      (error) => {
        assert.equal(error.code, "ERR_PRODUCTION_WEB_BUILD_MISSING");
        assert.match(error.message, /dist[\\/]+index\.html/);
        return true;
      },
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function createFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "web-server-fixture-"));
  const dist = path.join(root, "dist");
  await fs.mkdir(path.join(dist, "assets"), { recursive: true });
  await fs.writeFile(
    path.join(dist, "index.html"),
    "<!doctype html><html><body><main>fixture-index</main></body></html>",
    "utf8",
  );
  await fs.writeFile(path.join(dist, "assets", "app-abcdef123456.js"), "console.log('asset');", "utf8");
  return { root };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function request(server, method, requestPath) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: address.address,
        port: address.port,
        method,
        path: requestPath,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({
          statusCode: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}
