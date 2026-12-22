import assert from "node:assert/strict";
import http from "node:http";

// 仅转发到测试指定的 loopback 服务，绝不请求真实上游。
export async function createLoopbackProxy(target) {
  const origin = new URL(target);
  assert.equal(origin.hostname, "127.0.0.1");
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url);
    if (url.origin !== origin.origin) { res.writeHead(403).end(); return; }
    requests.push({ method: req.method, path: url.pathname });
    const headers = { ...req.headers, host: origin.host };
    delete headers["proxy-authorization"];
    const forwarded = http.request(url, {
      method: req.method,
      headers,
    }, (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    forwarded.on("error", () => res.writeHead(502).end());
    req.pipe(forwarded);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
