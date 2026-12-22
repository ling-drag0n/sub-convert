import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { normalizeSub2ApiTarget, sameSub2ApiTarget } from "../../../../shared/sub2api-target.mjs";
import { consoleJson } from "../../api/console-client.mjs";
import {
  hasPersonalConfig,
  personalIntegration,
  usePersonalSettings,
  writePersonalSettings,
} from "../../personal-settings.mjs";
import { formatSub2ApiProxy, normalizeSub2ApiSettings } from "../model/settings.mjs";
import { useMonitorPolling } from "./use-monitor-polling.mjs";
import { formatMonitorResult } from "../model/formatting.mjs";

function personalConfig(draft) {
  const baseUrl = normalizeSub2ApiTarget(draft.baseUrl);
  const adminApiKey = draft.adminApiKey.trim();
  if (!adminApiKey) throw new Error("请输入你自己的 Sub2API 管理 API Key");
  return { ...normalizeSub2ApiSettings(draft), baseUrl, adminApiKey };
}

export function useSub2ApiSettings({ ready, features = {}, scope, isAdmin = false, setError, setNotice }) {
  const allowDefault = isAdmin === true;
  const personal = usePersonalSettings(scope);
  const integration = useMemo(
    () => personalIntegration(personal, "sub2api", { allowDefault }),
    [allowDefault, personal],
  );
  const storedSettings = useMemo(
    () => normalizeSub2ApiSettings(
      personal?.sub2api?.config
        && typeof personal.sub2api.config === "object"
        && (allowDefault || personal.sub2api.source === "personal")
        ? personal.sub2api.config
        : {},
    ),
    [allowDefault, personal?.sub2api?.config, personal?.sub2api?.source],
  );
  const persistedSource = integration.source;
  const [draft, setDraft] = useState(storedSettings);
  const [draftSource, setDraftSource] = useState(persistedSource);
  const [groups, setGroups] = useState([]);
  const [proxies, setProxies] = useState([]);
  const [open, setOpen] = useState(false);
  const [error, setLocalError] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const optionsRequest = useRef(null);
  const invalidateOptions = useCallback(() => {
    optionsRequest.current?.abort();
    optionsRequest.current = null;
    setLoading(false);
    setGroups([]);
    setProxies([]);
  }, []);
  const monitor = useMonitorPolling({ ready, enabled: Boolean(features.sub2apiMonitor && isAdmin) });

  useEffect(() => {
    if (!open) {
      setDraft(storedSettings);
      setDraftSource(persistedSource);
    }
  }, [open, persistedSource, storedSettings]);
  useEffect(() => {
    setOpen(false);
    optionsRequest.current?.abort();
    optionsRequest.current = null;
    setDraft(storedSettings);
    setDraftSource(persistedSource);
    setGroups([]);
    setProxies([]);
    setLoading(false);
    setLocalError("");
    return () => optionsRequest.current?.abort();
  }, [allowDefault, scope]);

  const source = allowDefault
    ? (open ? draftSource : persistedSource)
    : "personal";
  const effective = persistedSource === "personal" ? storedSettings : normalizeSub2ApiSettings({});
  const openSettings = useCallback(() => {
    invalidateOptions();
    setDraft(storedSettings);
    setDraftSource(persistedSource);
    setLocalError("");
    setOpen(true);
  }, [invalidateOptions, persistedSource, storedSettings]);
  const closeSettings = useCallback(() => {
    invalidateOptions();
    setLocalError("");
    setOpen(false);
  }, [invalidateOptions]);
  const setSub2apiOpen = useCallback((nextOpen) => {
    if (nextOpen) openSettings();
    else closeSettings();
  }, [closeSettings, openSettings]);
  const update = useCallback((values) => {
    const next = { ...draft, ...values };
    const targetChanged = !sameSub2ApiTarget(draft.baseUrl, next.baseUrl);
    if (targetChanged || draft.adminApiKey.trim() !== next.adminApiKey.trim()) {
      invalidateOptions();
      setLocalError("");
      next.groupIds = [];
      next.proxyId = "";
      if (targetChanged && draft.baseUrl.trim()) next.adminApiKey = "";
    }
    setDraft(next);
  }, [draft, invalidateOptions]);
  const setSource = useCallback((nextSource) => {
    invalidateOptions();
    setDraftSource(allowDefault && nextSource === "default" ? "default" : "personal");
    setLocalError("");
  }, [allowDefault, invalidateOptions]);
  const clearPersonal = useCallback(() => {
    try {
      invalidateOptions();
      writePersonalSettings(scope, { sub2api: { source: "personal", config: {} } });
      setDraft(normalizeSub2ApiSettings({}));
      setDraftSource("personal");
      setLocalError("");
    } catch (clearError) {
      setLocalError(clearError.message);
    }
  }, [invalidateOptions, scope]);
  const toggleGroup = useCallback((groupId, checked) => {
    setDraft((current) => {
      const selected = new Set(current.groupIds);
      if (checked) selected.add(String(groupId));
      else selected.delete(String(groupId));
      return { ...current, groupIds: [...selected] };
    });
  }, []);
  const selectAllGroups = useCallback(() => {
    setDraft((current) => ({
      ...current,
      groupIds: [...new Set([...current.groupIds, ...groups.map((group) => String(group.id))])],
    }));
  }, [groups]);
  const clearGroups = useCallback(() => {
    setDraft((current) => ({ ...current, groupIds: [] }));
  }, []);

  const loadOptions = useCallback(async () => {
    optionsRequest.current?.abort();
    const controller = new AbortController();
    optionsRequest.current = controller;
    setLoading(true);
    setLocalError("");
    try {
      const integration = source === "personal"
        ? { source: "personal", config: personalConfig(draft) }
        : { source: "default" };
      const data = await consoleJson("/api/sub2api/options", {
        method: "POST",
        body: JSON.stringify({ integrations: { sub2api: integration } }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || optionsRequest.current !== controller) return;
      setGroups(Array.isArray(data.groups) ? data.groups : []);
      setProxies(Array.isArray(data.proxies) ? data.proxies : []);
      setLocalError([
        data.errors?.groups && `号池列表：${data.errors.groups}`,
        data.errors?.proxies && `代理列表：${data.errors.proxies}`,
      ].filter(Boolean).join("；"));
    } catch (requestError) {
      if (controller.signal.aborted || optionsRequest.current !== controller) return;
      setGroups([]);
      setProxies([]);
      setLocalError(requestError.message);
    } finally {
      if (optionsRequest.current === controller) {
        optionsRequest.current = null;
        setLoading(false);
      }
    }
  }, [draft, source]);

  const save = useCallback((event) => {
    event.preventDefault();
    setSaving(true);
    try {
      if (allowDefault && draftSource === "default") {
        writePersonalSettings(scope, { sub2api: { source: "default", config: storedSettings } });
        closeSettings();
        return;
      }
      writePersonalSettings(scope, {
        sub2api: { source: "personal", config: personalConfig(draft) },
      });
      closeSettings();
    } catch (saveError) {
      setLocalError(saveError.message);
    } finally {
      setSaving(false);
    }
  }, [allowDefault, closeSettings, draft, draftSource, scope, storedSettings]);

  const checkMonitor = useCallback(async () => {
    try {
      const data = await monitor.checkNow();
      if (data) {
        setNotice?.(formatMonitorResult(data.result));
        setError?.("");
      }
    } catch (requestError) {
      if (open) setLocalError(requestError.message);
      else setError?.(requestError.message);
    }
  }, [monitor, open, setError, setNotice]);

  const personalConfigured = hasPersonalConfig(personal, "sub2api", { allowDefault });
  const selectedSummary = source === "personal"
    ? personalConfigured && storedSettings.baseUrl
      ? `本机配置 · ${storedSettings.baseUrl}`
      : "本机未配置"
    : features.sub2apiConfigured ? "管理员后台默认" : "管理员后台未配置";
  return {
    sub2apiSettings: effective,
    sub2apiDraft: draft,
    sub2apiGroups: groups,
    sub2apiProxies: proxies,
    sub2apiOpen: open,
    sub2apiSource: source,
    sub2apiSummary: selectedSummary,
    sub2apiDefaultConfigured: allowDefault && features.sub2apiConfigured === true,
    sub2apiPersonalConfigured: personalConfigured,
    sub2apiReady: persistedSource === "personal"
      ? personalConfigured && Boolean(storedSettings.baseUrl && storedSettings.adminApiKey)
      : allowDefault && Boolean(features.sub2apiConfigured),
    sub2apiIntegration: integration,
    setSub2apiOpen,
    setSub2apiSource: setSource,
    clearSub2ApiPersonal: clearPersonal,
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
    monitorError: monitor.error,
    monitorChecking: monitor.checking,
    checkMonitor,
    formatSub2ApiProxy,
    isAdmin,
  };
}
