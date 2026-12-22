import { useCallback, useSyncExternalStore } from "react";

const STORAGE_PREFIX = "sub-convert:personal-settings:v1:";
const subscribers = new Map();
const snapshotCache = new Map();

function storage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function keyFor(scope) {
  return `${STORAGE_PREFIX}${encodeURIComponent(String(scope || "anonymous"))}`;
}

function notify(scope) {
  for (const listener of subscribers.get(String(scope || "anonymous")) || []) listener();
}

export function readPersonalSettings(scope) {
  const normalized = String(scope || "anonymous");
  let raw = "";
  try { raw = storage()?.getItem(keyFor(normalized)) || ""; } catch {}
  const cached = snapshotCache.get(normalized);
  if (cached?.raw === raw) return cached.value;
  if (!raw) {
    snapshotCache.set(normalized, { raw, value: EMPTY_SETTINGS });
    return EMPTY_SETTINGS;
  }
  try {
    const value = JSON.parse(raw);
    const next = value && typeof value === "object" && !Array.isArray(value) ? value : EMPTY_SETTINGS;
    snapshotCache.set(normalized, { raw, value: next });
    return next;
  } catch {
    snapshotCache.set(normalized, { raw, value: EMPTY_SETTINGS });
    return EMPTY_SETTINGS;
  }
}

export function writePersonalSettings(scope, patch) {
  const current = readPersonalSettings(scope);
  const next = { ...current, ...(patch && typeof patch === "object" ? patch : {}) };
  const target = storage();
  if (!target) throw new Error("本机存储不可用，无法保存个人配置");
  try {
    target.setItem(keyFor(scope), JSON.stringify(next));
  } catch {
    throw new Error("本机存储不可用，无法保存个人配置");
  }
  snapshotCache.delete(String(scope || "anonymous"));
  notify(scope);
  return next;
}

export function clearPersonalSettings(scope, module = null) {
  const current = readPersonalSettings(scope);
  const target = storage();
  if (!target) throw new Error("本机存储不可用，无法清除个人配置");
  if (!module) {
    try { target.removeItem(keyFor(scope)); } catch { throw new Error("本机存储不可用，无法清除个人配置"); }
    snapshotCache.delete(String(scope || "anonymous"));
    notify(scope);
    return {};
  }
  const next = { ...current };
  delete next[module];
  try {
    if (Object.keys(next).length) target.setItem(keyFor(scope), JSON.stringify(next));
    else target.removeItem(keyFor(scope));
  } catch {
    throw new Error("本机存储不可用，无法清除个人配置");
  }
  snapshotCache.delete(String(scope || "anonymous"));
  notify(scope);
  return next;
}

export function subscribePersonalSettings(scope, listener) {
  const normalized = String(scope || "anonymous");
  let set = subscribers.get(normalized);
  if (!set) subscribers.set(normalized, set = new Set());
  set.add(listener);
  const onStorage = (event) => {
    if (event.key === null || event.key === keyFor(normalized)) listener();
  };
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    globalThis.removeEventListener?.("storage", onStorage);
    set.delete(listener);
    if (!set.size) subscribers.delete(normalized);
  };
}

export function usePersonalSettings(scope) {
  const subscribe = useCallback((listener) => subscribePersonalSettings(scope, listener), [scope]);
  const getSnapshot = useCallback(() => readPersonalSettings(scope), [scope]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function personalIntegration(snapshot, module, { allowDefault = false } = {}) {
  const value = snapshot?.[module];
  if (!value || typeof value !== "object") {
    return allowDefault ? { source: "default" } : { source: "personal", config: {} };
  }
  if (value.source === "personal") {
    return {
      source: "personal",
      config: value.config && typeof value.config === "object" ? value.config : {},
    };
  }
  if (allowDefault && value.source === "default") return { source: "default" };
  return { source: "personal", config: {} };
}

export function hasPersonalConfig(snapshot, module, { allowDefault = false } = {}) {
  const value = snapshot?.[module];
  const config = value && (value.source === "personal" || (allowDefault && value.source === "default"))
    ? value.config
    : null;
  return Boolean(config && typeof config === "object" && !Array.isArray(config) && Object.keys(config).length);
}

export function personalSettingsKey(scope) {
  return keyFor(scope);
}

const EMPTY_SETTINGS = Object.freeze({});
