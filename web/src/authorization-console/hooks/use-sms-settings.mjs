import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bootstrapConsole, consoleJson } from "../../api/console-client.mjs";
import { resolveSmsProvider, withSmsProviderDefaults } from "../model/settings.mjs";
import { formatSmsCountryName } from "../model/sms.mjs";
const defaultSmsSettings = () => ({ selectedProviderId: "luban", configs: { luban: {} } });
function fromAdminSettings(data) {
  const sms = data.integrations.sms || {};
  const providerId = sms.providerId || "";
  const config = {}, configured = {};
  for (const [key, value] of Object.entries(sms.config || {})) {
    if (value?.configured === true) { configured[key] = true; config[key] = ""; }
    else config[key] = value;
  }
  return {
    selectedProviderId: providerId,
    configs: { [providerId]: config },
    configuredFields: { [providerId]: configured },
  };
}

export function useSmsSettings({ features, isAdmin = false }) {
  const [settings, setSettings] = useState(defaultSmsSettings);
  const [draft, setDraft] = useState(defaultSmsSettings);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [options, setOptions] = useState([]);
  const [loading, setLoading] = useState(false);
  const requestRef = useRef({ id: 0, controller: null });
  const definitions = useMemo(
    () => (Array.isArray(features.smsProviders) ? features.smsProviders : []),
    [features.smsProviders],
  );
  const activeProvider = useMemo(() => {
    const provider = resolveSmsProvider(definitions, settings);
    return isAdmin ? provider : {
      ...provider, id: features.smsProviderId || "",
      ready: features.smsConfigured === true,
    };
  }, [definitions, settings, isAdmin, features.smsProviderId, features.smsConfigured]);
  const draftProvider = useMemo(() => resolveSmsProvider(definitions, draft), [definitions, draft]);
  const withDefaults = useCallback((value) => ({
    ...withSmsProviderDefaults(definitions, value),
    configuredFields: value?.configuredFields || {},
  }), [definitions]);

  useEffect(() => {
    if (!isAdmin) return undefined;
    const controller = new AbortController();
    void consoleJson("/api/admin/settings", {
      signal: controller.signal,
      ensureSession: false,
    }).then((data) => {
      if (!controller.signal.aborted) setSettings(fromAdminSettings(data));
    }).catch(() => {});
    return () => controller.abort();
  }, [isAdmin]);
  useEffect(() => () => requestRef.current.controller?.abort(), []);

  const invalidateRequest = useCallback(() => {
    requestRef.current.controller?.abort();
    requestRef.current = {
      id: requestRef.current.id + 1,
      controller: null,
    };
    setLoading(false);
  }, []);

  const openSettings = useCallback(() => {
    invalidateRequest();
      setDraft(withDefaults(settings));
    setOptions([]);
    setError("");
    setOpen(true);
  }, [invalidateRequest, settings, withDefaults]);

  const closeSettings = useCallback(() => {
    invalidateRequest();
    setOptions([]);
    setError("");
    setOpen(false);
  }, [invalidateRequest]);

  const setSmsOpen = useCallback((nextOpen) => {
    if (nextOpen) openSettings();
    else closeSettings();
  }, [closeSettings, openSettings]);

  const updateProvider = useCallback((providerId) => {
    invalidateRequest();
    setDraft((current) => withDefaults({ ...current, selectedProviderId: providerId }));
    setOptions([]);
    setError("");
  }, [invalidateRequest, withDefaults]);

  const updateField = useCallback((values) => {
    invalidateRequest();
    const providerId = draftProvider.id;
    setDraft((current) => ({
      ...current,
      configs: {
        ...(current.configs || {}),
        [providerId]: { ...(current.configs?.[providerId] || {}), ...values },
      },
    }));
    setOptions([]);
  }, [draftProvider.id, invalidateRequest]);

  const loadOptions = useCallback(async () => {
    const provider = resolveSmsProvider(definitions, draft);
    if (!provider.definition?.optionsEndpoint) return;
    if (provider.id !== settings.selectedProviderId || !settings.configuredFields?.[provider.id]?.apiKey) {
      setError("请先保存当前平台的 API Key，再查询已保存集成的价格");
      return;
    }
    requestRef.current.controller?.abort();
    const requestId = requestRef.current.id + 1;
    const controller = new AbortController();
    requestRef.current = { id: requestId, controller };
    setLoading(true);
    setError("");
    try {
      const data = await consoleJson(provider.definition.optionsEndpoint, {
        method: "POST",
        body: "{}",
        signal: controller.signal,
      });
      if (controller.signal.aborted || requestRef.current.id !== requestId) return;
      const nextOptions = Array.isArray(data.options) ? data.options : [];
      setOptions(nextOptions);
      const current = provider.config.maxPrice
        ? nextOptions.find((option) => option.country === provider.config.country) || nextOptions[0]
        : nextOptions[0];
      if (!current) throw new Error("当前没有可购买的国家号码");
      setDraft((currentDraft) => ({
        ...currentDraft,
        configs: {
          ...currentDraft.configs,
          [provider.id]: {
            ...currentDraft.configs?.[provider.id],
            country: current.country,
            maxPrice: String(current.price),
            countryLabel: formatSmsCountryName(current),
          },
        },
      }));
    } catch (requestError) {
      if (controller.signal.aborted || requestRef.current.id !== requestId) return;
      setOptions([]);
      setError(requestError.message);
    } finally {
      if (requestRef.current.id === requestId) {
        requestRef.current.controller = null;
        setLoading(false);
      }
    }
  }, [definitions, draft, settings]);

  const save = useCallback(async (event) => {
    event.preventDefault();
    if (!isAdmin) {
      setError("短信平台配置由管理员统一管理");
      return;
    }
    const provider = resolveSmsProvider(definitions, draft);
    if (!provider.definition) return setError("请选择接码平台");
    const configured = draft.configuredFields?.[provider.id] || {};
    const missing = (provider.definition.fields || []).find(
      (field) => field.required !== false
        && !String(provider.config[field.key] || "").trim()
        && configured[field.key] !== true,
    );
    if (missing) return setError(`请填写${missing.label}`);
    if (provider.customEntries?.error) return setError(provider.customEntries.error);
    const secretConfig = Object.fromEntries(
      Object.entries(provider.config).filter(([key, value]) => String(value || "").trim()),
    );
    requestRef.current.controller?.abort();
    const controller = new AbortController();
    const requestId = requestRef.current.id + 1;
    requestRef.current = { id: requestId, controller };
    setLoading(true);
    try {
      const saved = await consoleJson("/api/admin/settings", {
        method: "PATCH",
        ensureSession: false,
        signal: controller.signal,
        body: JSON.stringify({
          integrations: {
            sms: {
              providerId: provider.id,
              config: secretConfig,
            },
          },
        }),
      });
      if (controller.signal.aborted || requestRef.current.id !== requestId) return;
      setSettings(fromAdminSettings(saved));
      await bootstrapConsole({ force: true, signal: controller.signal });
      closeSettings();
    } catch (requestError) {
      if (!controller.signal.aborted && requestRef.current.id === requestId) setError(requestError.message);
    } finally {
      if (requestRef.current.id === requestId) setLoading(false);
    }
    return undefined;
  }, [closeSettings, definitions, draft, isAdmin]);

  return {
    smsDefinitions: definitions,
    smsSettings: settings,
    activeSmsProvider: activeProvider,
    draftSmsProvider: draftProvider,
    smsOptions: options,
    smsLoading: loading,
    smsOpen: open,
    setSmsOpen,
    smsError: error,
    openSms: openSettings,
    updateSmsProvider: updateProvider,
    updateSmsField: updateField,
    loadSmsOptions: loadOptions,
    saveSms: save,
  };
}
