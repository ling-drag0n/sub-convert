import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function withOAuthRefreshLock({
  endpoint,
  clientId,
  refreshToken,
  paths = [],
  directory = process.env.SUB_CONVERT_OAUTH_LOCK_ROOT || path.join(
    os.tmpdir(), `sub-convert-oauth-refresh-${process.getuid?.() ?? "user"}`,
  ),
}, operation) {
  const root = path.resolve(directory);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw lockError("OAUTH_REFRESH_LOCK_INVALID", "OAuth refresh lock root is not a private directory");
  }
  const tokenKey = fingerprint(["token", new URL(endpoint).href, String(clientId), String(refreshToken)]);
  const keys = [...new Set([
    tokenKey,
    ...paths.map((value) => fingerprint(["path", process.platform === "win32"
      ? path.resolve(value).toLowerCase() : path.resolve(value)])),
  ])].sort();
  const owned = [];
  let requestStarted = false;
  let rejected = false;
  let failed = false;
  let primaryError = null;
  let cleanupError = null;
  try {
    for (const key of keys) {
      const lockPath = path.join(root, key);
      try {
        await fs.mkdir(lockPath, { mode: 0o700 });
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        let owner;
        try {
          owner = JSON.parse(await fs.readFile(path.join(lockPath, "owner.json"), "utf8"));
        } catch {}
        if (owner?.status === "outcome_unknown") {
          throw lockError("OAUTH_REFRESH_OUTCOME_UNKNOWN", "Previous OAuth refresh outcome is unconfirmed; do not reuse the old refresh token");
        }
        // 意外退出后的锁也保持关闭；刷新是否已被远端消费没有可靠证据。
        throw lockError("OAUTH_REFRESH_IN_PROGRESS", "OAuth refresh is active or its previous outcome is unconfirmed");
      }
      owned.push({ lockPath, token: key === tokenKey });
      await fs.writeFile(path.join(lockPath, "owner.json"), JSON.stringify({
        pid: process.pid, started_at: new Date().toISOString(),
      }), { mode: 0o600, flag: "wx" });
    }
    return await operation({
      markRequestStarted: () => { requestStarted = true; },
      markRejected: () => { rejected = true; },
    });
  } catch (error) {
    failed = true;
    primaryError = error;
    if (requestStarted && isPreSendFailure(error)) requestStarted = false;
    throw error;
  } finally {
    for (const { lockPath, token } of owned.reverse()) {
      try {
        if (token && failed && requestStarted && !rejected) {
          // 请求可能已被处理；只有明确拒绝才允许用旧 RT 再次尝试。
          await fs.writeFile(path.join(lockPath, "owner.json"), JSON.stringify({
            pid: process.pid, status: "outcome_unknown", updated_at: new Date().toISOString(),
          }), { mode: 0o600 });
          continue;
        }
        await fs.rm(path.join(lockPath, "owner.json"), { force: true });
        await fs.rmdir(lockPath);
      } catch (error) {
        cleanupError = combineCleanupErrors(cleanupError, error);
      }
    }
    if (cleanupError) {
      if (failed) {
        if (primaryError && typeof primaryError === "object") {
          try { primaryError.cleanupError = cleanupError; } catch {}
        }
      } else {
        throw cleanupError;
      }
    }
  }
}

function combineCleanupErrors(previous, next) {
  if (!previous) return next;
  return new AggregateError([previous, next], "OAuth refresh lock cleanup failed");
}

function isPreSendFailure(error) {
  const seen = new Set();
  let current = error;
  let nativePreSend = false;
  for (let depth = 0; current && depth < 4 && !seen.has(current); depth += 1) {
    seen.add(current);
    const code = String(current.code || "").toUpperCase();
    if (code === "PROXY_CONNECTION_RETRY" || /proxy/i.test(String(current.message || ""))) {
      return false;
    }
    if ([
      "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED",
      "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL",
    ].includes(code)) nativePreSend = true;
    current = current.cause;
  }
  return nativePreSend;
}

function fingerprint(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function lockError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code, status: 409, retryable: false });
}
