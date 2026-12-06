import { consoleFetch } from "./console-client.mjs";

// 工作台只访问本机 API；鉴权和令牌刷新统一由 console-client 持有。
export function studioFetch(path, options = {}) {
  if (typeof path === "string" && path.startsWith("/api/")) return consoleFetch(path, options);
  if (path === "/privacy-reset") return globalThis.fetch(path, { ...options, cache: "no-store" });
  return Promise.reject(new Error("工作台请求必须使用本地服务接口"));
}
