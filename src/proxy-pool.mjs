import { createHash, randomUUID } from "node:crypto";
import { parseProxyPool, proxyHasSid } from "../shared/proxy-pool.mjs";

const USER_SESSION = /(^|-)sid-[A-Za-z0-9]+(?=-|$)/;
const PASSWORD_SESSION = /^(.*-[A-Za-z]{2})-([0-9]{8})-(\d+m)$/i;

// SID 由 Attempt 确定：进程重启和检查点恢复无需另存 SID，也不会换出口会话。
export function materializeProxy(template, attemptId) {
  const pool = parseProxyPool(template);
  if (pool.length > 1) throw new TypeError("一次代理展开只接受一条已分配的模板");
  const [proxy] = pool;
  if (!proxy) return null;
  if (!attemptId) throw new TypeError("代理展开需要 Environment Attempt ID");
  const digest = createHash("sha256").update(String(attemptId)).digest("hex");
  const url = new URL(proxy);
  let username = decodeURIComponent(url.username);
  let password = decodeURIComponent(url.password);
  if (proxyHasSid(proxy)) {
    username = username.replace(/\{sid\}/gi, digest.slice(0, 16));
    password = password.replace(/\{sid\}/gi, digest.slice(0, 16));
  } else if (USER_SESSION.test(username)) {
    username = username.replace(USER_SESSION, `$1sid-${digest.slice(0, 8)}`);
  } else {
    password = password.replace(PASSWORD_SESSION, (_, prefix, _sid, duration) =>
      `${prefix}-${10_000_000 + Number.parseInt(digest.slice(0, 8), 16) % 90_000_000}-${duration}`);
  }
  url.username = encodeURIComponent(username);
  url.password = encodeURIComponent(password);
  return url.toString();
}

export function proxySupportsSessionRotation(template) {
  try {
    const url = new URL(template);
    return proxyHasSid(template)
      || USER_SESSION.test(decodeURIComponent(url.username))
      || PASSWORD_SESSION.test(decodeURIComponent(url.password));
  } catch {
    return false;
  }
}

export function rotateProxySession(template) {
  return materializeProxy(template, randomUUID());
}

export function createProxyPoolAllocator() {
  const cursors = new Map();
  return Object.freeze({
    select(value) {
      const pool = parseProxyPool(value);
      if (!pool.length) return null;
      const key = pool.join("\n");
      const index = cursors.get(key) || 0;
      cursors.set(key, (index + 1) % pool.length);
      return pool[index];
    },
    canRotate(value, currentTemplate = null) {
      const pool = parseProxyPool(value);
      return pool.length > 1 || pool.some(proxySupportsSessionRotation)
        || (currentTemplate !== null && pool[0] !== currentTemplate);
    },
  });
}
