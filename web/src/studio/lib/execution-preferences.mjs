import { parseReloginConcurrency } from "./concurrency.mjs";

export const EXECUTION_PREFERENCES_STORAGE_KEY = "sub-convert:execution-preferences:v1";
export const DEFAULT_RELOGIN_CONCURRENCY = 5;

export function clampReloginConcurrency(value, limit) {
  const requested = parseReloginConcurrency(value);
  const maximum = parseReloginConcurrency(limit);
  if (requested === null) return null;
  return maximum === null ? requested : Math.min(requested, maximum);
}

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function normalize(value) {
  return parseReloginConcurrency(value) || DEFAULT_RELOGIN_CONCURRENCY;
}

/**
 * 读取仅包含执行偏好的本地存储记录；这里不接触账号、令牌或登录资料。
 */
export function readReloginConcurrencyPreference(storage = browserStorage()) {
  if (typeof storage?.getItem !== "function") return DEFAULT_RELOGIN_CONCURRENCY;
  try {
    const raw = storage.getItem(EXECUTION_PREFERENCES_STORAGE_KEY);
    if (!raw) return DEFAULT_RELOGIN_CONCURRENCY;
    const parsed = JSON.parse(raw);
    return normalize(parsed?.reloginConcurrency);
  } catch {
    return DEFAULT_RELOGIN_CONCURRENCY;
  }
}

/**
 * 保存并发偏好。存储不可用或配额已满时返回 false，但不影响当前任务执行。
 */
export function writeReloginConcurrencyPreference(value, storage = browserStorage()) {
  const concurrency = parseReloginConcurrency(value);
  if (concurrency === null || typeof storage?.setItem !== "function") return false;
  try {
    storage.setItem(EXECUTION_PREFERENCES_STORAGE_KEY, JSON.stringify({
      version: 1,
      reloginConcurrency: concurrency,
    }));
    return true;
  } catch {
    return false;
  }
}

