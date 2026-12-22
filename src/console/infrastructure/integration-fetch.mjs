import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";

// 用户自填集成只能连接公网；管理员配置的固定集成可使用内网。
// DNS 结果直接用于连接，避免“校验一个地址，连接另一个地址”。
export function createIntegrationFetch({ trustedUrl = "", lookup = dns.lookup } = {}) {
  return async function integrationFetch(value, options = {}) {
    let url = new URL(value);
    const trusted = trustedUrl ? new URL(trustedUrl) : null;
    const headers = new Headers(options.headers);
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      options.signal?.throwIfAborted();
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("集成接口地址无效");
      }
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const records = net.isIP(hostname)
        ? [{ address: hostname, family: net.isIP(hostname) }]
        : await lookup(hostname, { all: true });
      const allowPrivate = trusted && url.origin === trusted.origin;
      if (!records.length || (!allowPrivate && records.some(({ address }) => !isPublicAddress(address)))) {
        throw new Error("个人集成只支持公网地址；内网集成请由管理员配置");
      }
      const address = records[0];
      const response = await request(url, options, headers, address);
      if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.has("location")) return response;
      if (options.redirect === "manual") return response;
      await response.body?.cancel();
      if (options.redirect === "error") throw new Error("集成接口不接受重定向");
      const next = new URL(response.headers.get("location"), url);
      if (next.origin !== url.origin) {
        // 自定义地址从不继承管理员秘密；跨站重定向也不转发敏感请求头。
        for (const name of [...headers.keys()]) {
          if (!["accept", "user-agent"].includes(name)) headers.delete(name);
        }
      }
      if (String(options.method || "GET").toUpperCase() !== "GET") throw new Error("POST 集成接口不接受重定向");
      url = next;
    }
    throw new Error("集成接口重定向次数过多");
  };
}

export function isPublicAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224
      && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
      && !(a === 192 && (b === 168 || b === 0)) && !(a === 100 && b >= 64 && b <= 127)
      && !(a === 198 && (b === 18 || b === 19));
  }
  return net.isIPv6(address) && /^[23][0-9a-f]{0,3}:/i.test(address);
}

function request(url, options, headers, address) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(url, {
      method: options.method || "GET", signal: options.signal,
      headers: Object.fromEntries(headers), autoSelectFamily: false,
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
    }, (incoming) => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const status = incoming.statusCode || 502;
      resolve(new Response([204, 205, 304].includes(status) ? null : Readable.toWeb(incoming), { status, headers: responseHeaders }));
    });
    req.on("error", reject);
    req.end(options.body || undefined);
  });
}
