import { useCallback, useEffect, useRef, useState } from "react";
import { bootstrapConsole, consoleJson } from "../../api/console-client.mjs";
import { formatSub2ApiProxy, normalizeSub2ApiSettings } from "../model/settings.mjs";
import { useMonitorPolling } from "./use-monitor-polling.mjs";

function fromAdminSettings(value) {
  const sub2api = value?.integrations?.sub2api && typeof value.integrations.sub2api === "object"
    ? value.integrations.sub2api
    : {};
  const adminApiKeyConfigured = sub2api.adminApiKey?.configured === true;
  return {
    ...normalizeSub2ApiSettings({
      ...sub2api,
      adminApiKey: adminApiKeyConfigured ? "" : sub2api.adminApiKey,
    }),
    adminApiKeyConfigured,
  };
}

export function useSub2ApiSettings({ ready, features, isAdmin = false, setError, setNotice }) {
  const [settings, setSettings] = useState(() => normalizeSub2ApiSettings({}));
  const [draft, setDraft] = useState(() => normalizeSub2ApiSettings({}));
  const [groups, setGroups] = useState([]);
  const [proxies, setProxies] = useState([]);
  const [open, setOpen] = useState(false);
  const [error, setLocalError] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const optionsRequestRef = useRef({ id: 0, controller: null });
  const saveRequestRef = useRef({ id: 0, controller: null });
  const monitor = useMonitorPolling({ ready, enabled: Boolean(features.sub2apiMonitor) });

  useEffect(() => {
    if (!ready || !isAdmin) return undefined;
    const controller = new AbortController();
    void consoleJson("/api/admin/settings", {
      signal: controller.signal,
      ensureSession: false,
    }).then((data) => {
      if (!controller.signal.aborted) setSettings(fromAdminSettings(data));
    }).catch((requestError) => {
      if (!controller.signal.aborted) setError(requestError.message);
    });
    return () => controller.abort();
  }, [isAdmin, ready, setError]);
  useEffect(() => {
    const monitorEnabled = Boolean(monitor.status.enabled);
    setSettings((current) => (
      current.monitorEnabled === monitorEnabled ? current : { ...current, monitorEnabled }
    ));
  }, [monitor.status.enabled]);
  useEffect(() => () => {
    optionsRequestRef.current.controller?.abort();
    optionsRequestRef.current = {
      id: optionsRequestRef.current.id + 1,
      controller: null,
    };
    saveRequestRef.current.controller?.abort();
    saveRequestRef.current = {
      id: saveRequestRef.current.id + 1,
      controller: null,
    };
  }, []);

  const invalidateOptionsRequest = useCallback(() => {
    optionsRequestRef.current.controller?.abort();
    optionsRequestRef.current = {
      id: optionsRequestRef.current.id + 1,
      controller: null,
    };
    setLoading(false);
  }, []);

  const invalidateSaveRequest = useCallback(() => {
    saveRequestRef.current.controller?.abort();
    saveRequestRef.current = {
      id: saveRequestRef.current.id + 1,
      controller: null,
    };
    setSaving(false);
  }, []);

  const openSettings = useCallback(() => {
    invalidateOptionsRequest();
    invalidateSaveRequest();
    setDraft({ ...settings, monitorEnabled: Boolean(monitor.status.enabled) });
    setGroups([]);
    setProxies([]);
    setLocalError("");
    setOpen(true);
  }, [invalidateOptionsRequest, invalidateSaveRequest, monitor.status.enabled, settings]);

  const closeSettings = useCallback(() => {
    invalidateOptionsRequest();
    invalidateSaveRequest();
    setGroups([]);
    setProxies([]);
    setLocalError("");
    setOpen(false);
  }, [invalidateOptionsRequest, invalidateSaveRequest]);

  const setSub2apiOpen = useCallback((nextOpen) => {
    if (nextOpen) openSettings();
    else closeSettings();
  }, [closeSettings, openSettings]);

  const update = useCallback((values) => {
    invalidateOptionsRequest();
    invalidateSaveRequest();
    setGroups([]);
    setProxies([]);
    setDraft((current) => ({ ...current, ...values }));
  }, [invalidateOptionsRequest, invalidateSaveRequest]);
  const toggleGroup = useCallback((groupId, checked) => {
    invalidateSaveRequest();
    setDraft((current) => {
      const selected = new Set(current.groupIds);
      if (checked) selected.add(String(groupId));
      else selected.delete(String(groupId));
      return { ...current, groupIds: [...selected] };
    });
  }, [invalidateSaveRequest]);
  const selectAllGroups = useCallback(() => {
    invalidateSaveRequest();
    setDraft((current) => ({ ...current, groupIds: groups.map((group) => String(group.id)) }));
  }, [groups, invalidateSaveRequest]);
  const clearGroups = useCallback(() => {
    invalidateSaveRequest();
    setDraft((current) => ({ ...current, groupIds: [] }));
  }, [invalidateSaveRequest]);

  const loadOptions = useCallback(async (nextSettings = draft) => {
    invalidateOptionsRequest();
    const requestId = optionsRequestRef.current.id + 1;
    const controller = new AbortController();
    optionsRequestRef.current = { id: requestId, controller };
    setLoading(true);
    setLocalError("");
    try {
      const data = await consoleJson("/api/sub2api/options", {
        method: "POST",
        body: "{}",
        signal: controller.signal,
      });
      if (controller.signal.aborted || optionsRequestRef.current.id !== requestId) return;
      setGroups(Array.isArray(data.groups) ? data.groups : []);
      setProxies(Array.isArray(data.proxies) ? data.proxies : []);
    } catch (requestError) {
      if (controller.signal.aborted || optionsRequestRef.current.id !== requestId) return;
      setGroups([]);
      setProxies([]);
      setLocalError(requestError.message);
    } finally {
      if (optionsRequestRef.current.id === requestId) {
        optionsRequestRef.current.controller = null;
        setLoading(false);
      }
    }
  }, [draft, invalidateOptionsRequest]);

  const save = useCallback(async (event) => {
    event.preventDefault();
    if (!isAdmin) {
      setLocalError("Sub2API 目标由管理员统一管理，访客和 Key 只能使用已授权配置");
      return;
    }
    const baseUrl = String(draft.baseUrl || "").trim();
    const adminApiKey = String(draft.adminApiKey || "").trim();
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) return setLocalError("请输入 http:// 或 https:// 开头的 Sub2API 后端地址");
    if (!adminApiKey && !draft.adminApiKeyConfigured) return setLocalError("请输入 Sub2API 管理员 API Key");
    const next = {
      ...normalizeSub2ApiSettings(draft),
      baseUrl: baseUrl.replace(/\/+$/, ""),
      adminApiKey,
    };
    const requestId = saveRequestRef.current.id + 1;
    const controller = new AbortController();
    saveRequestRef.current = { id: requestId, controller };
    setSaving(true);
    try {
      const saved = await consoleJson("/api/admin/settings", {
        method: "PATCH",
        ensureSession: false,
        body: JSON.stringify({
          integrations: {
            sub2api: {
              baseUrl: next.baseUrl,
              groupIds: next.groupIds,
              proxyId: next.proxyId,
              concurrency: next.concurrency === "" ? "" : Number(next.concurrency),
              loadFactor: next.loadFactor === "" ? "" : Number(next.loadFactor),
              priority: next.priority === "" ? "" : Number(next.priority),
              modelWhitelist: next.modelWhitelist,
              codexFingerprintMode: next.codexFingerprintMode,
              monitorEnabled: next.monitorEnabled,
              ...(adminApiKey ? { adminApiKey } : {}),
            },
          },
        }),
        signal: controller.signal,
      });
      const nextMonitor = await monitor.load({ signal: controller.signal });
      if (controller.signal.aborted || saveRequestRef.current.id !== requestId) return;
      setSettings(fromAdminSettings(saved));
      await bootstrapConsole({ force: true, signal: controller.signal });
      monitor.setStatus(nextMonitor);
      closeSettings();
      setLocalError("");
    } catch (requestError) {
      if (!controller.signal.aborted && saveRequestRef.current.id === requestId) {
        setLocalError(requestError.message);
      }
    } finally {
      if (saveRequestRef.current.id === requestId) {
        saveRequestRef.current.controller = null;
        setSaving(false);
      }
    }
  }, [closeSettings, draft, isAdmin, monitor]);

  const checkMonitor = useCallback(async () => {
    try {
      const data = await monitor.checkNow();
      if (data) {
        setNotice(formatMonitorResult(data.result));
        setError("");
      }
    } catch (requestError) {
      if (open) setLocalError(requestError.message);
      else setError(requestError.message);
    }
  }, [monitor, open, setError, setNotice]);

  return {
    sub2apiSettings: settings,
    sub2apiDraft: draft,
    sub2apiGroups: groups,
    sub2apiProxies: proxies,
    sub2apiOpen: open,
    setSub2apiOpen,
    sub2apiError: error,
    sub2apiLoading: loading,
    sub2apiSaving: saving,
    openSub2Api: openSettings,
    updateSub2Api: update,
    toggleSub2ApiGroup: toggleGroup,
    selectAllSub2ApiGroups: selectAllGroups,
    clearSub2ApiGroups: clearGroups,
    loadSub2ApiOptions: loadOptions,
    saveSub2Api: save,
    monitorStatus: monitor.status,
    monitorChecking: monitor.checking,
    checkMonitor,
    formatSub2ApiProxy,
  };
}

function formatMonitorResult(result) {
  if (!result || typeof result !== "object") return "号池巡检已完成";
  const parts = [`检查 ${Number(result.checked || 0)} 条异常记录`];
  if (result.started) parts.push(`已启动自动修复 ${result.started} 条`);
  if (result.updated) parts.push(`已更新 ${result.updated} 条`);
  if (result.blocked) parts.push(`永久跳过 ${result.blocked} 条`);
  if (result.ineligible) parts.push(`需人工 ${result.ineligible} 条`);
  if (result.missingTask) parts.push(`本地无任务 ${result.missingTask} 条`);
  if (result.busy) parts.push(`正在运行 ${result.busy} 条`);
  if (result.cooldown) parts.push(`冷却中 ${result.cooldown} 条`);
  return parts.join("，");
}
