import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { consoleJson } from "../../api/console-client.mjs";
import {
  hasPersonalConfig,
  personalIntegration,
  usePersonalSettings,
  writePersonalSettings,
} from "../../personal-settings.mjs";
import {
  hasSmsBowerPriceSnapshot,
  normalizeSmsBowerRoutes,
  resolveSmsProvider,
  withSmsProviderDefaults,
} from "../model/settings.mjs";
import { formatSmsCountryName } from "../model/sms.mjs";

const defaultSmsSettings = () => ({ selectedProviderId: "luban", configs: { luban: {} } });

function defaultProvider(definitions, features) {
  const providerId = features.smsProviderId || definitions[0]?.id || "";
  const definition = definitions.find((item) => item.id === providerId);
  return {
    id: providerId,
    name: definition?.name || providerId,
    definition,
    config: {},
    ready: features.smsConfigured === true,
    summary: features.smsConfigured ? "管理员后台默认" : "",
    customEntries: null,
  };
}

export function useSmsSettings({ features = {}, scope, isAdmin = false }) {
  const allowDefault = isAdmin === true;
  const definitions = useMemo(
    () => (Array.isArray(features.smsProviders) ? features.smsProviders : []),
    [features.smsProviders],
  );
  const personal = usePersonalSettings(scope);
  const integration = useMemo(
    () => personalIntegration(personal, "sms", { allowDefault }),
    [allowDefault, personal],
  );
  const storedSettings = useMemo(() => withSmsProviderDefaults(
    definitions,
    personal?.sms?.config
      && typeof personal.sms.config === "object"
      && (allowDefault || personal.sms.source === "personal")
      ? personal.sms.config
      : defaultSmsSettings(),
  ), [allowDefault, definitions, personal?.sms?.config, personal?.sms?.source]);
  const persistedSource = integration.source;
  const [draft, setDraft] = useState(storedSettings);
  const [draftSource, setDraftSource] = useState(persistedSource);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [options, setOptions] = useState([]);
  const [loading, setLoading] = useState(false);
  const [optionsQueried, setOptionsQueried] = useState(false);
  const [optionsError, setOptionsError] = useState("");
  const optionsRequest = useRef(null);
  const invalidateOptions = useCallback(() => {
    optionsRequest.current?.abort();
    optionsRequest.current = null;
    setLoading(false);
    setOptions([]);
    setOptionsQueried(false);
    setOptionsError("");
  }, []);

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
    setOptions([]);
    setLoading(false);
    setOptionsQueried(false);
    setOptionsError("");
    setError("");
    return () => optionsRequest.current?.abort();
  }, [allowDefault, scope]);

  const source = allowDefault
    ? (open ? draftSource : persistedSource)
    : "personal";
  const activeProvider = persistedSource === "personal"
    ? resolveSmsProvider(definitions, storedSettings)
    : defaultProvider(definitions, features);
  const draftProvider = useMemo(() => resolveSmsProvider(definitions, draft), [definitions, draft]);

  const openSettings = useCallback(() => {
    invalidateOptions();
    setDraft(storedSettings);
    setDraftSource(persistedSource);
    setError("");
    setOpen(true);
  }, [invalidateOptions, persistedSource, storedSettings]);
  const closeSettings = useCallback(() => {
    invalidateOptions();
    setError("");
    setOpen(false);
  }, [invalidateOptions]);
  const setSmsOpen = useCallback((nextOpen) => {
    if (nextOpen) openSettings();
    else closeSettings();
  }, [closeSettings, openSettings]);
  const setSource = useCallback((nextSource) => {
    invalidateOptions();
    setDraftSource(allowDefault && nextSource === "default" ? "default" : "personal");
    setError("");
  }, [allowDefault, invalidateOptions]);
  const clearPersonal = useCallback(() => {
    try {
      invalidateOptions();
      writePersonalSettings(scope, { sms: { source: "personal", config: {} } });
      setDraft(defaultSmsSettings());
      setDraftSource("personal");
      setError("");
    } catch (clearError) {
      setError(clearError.message);
    }
  }, [invalidateOptions, scope]);
  const updateProvider = useCallback((providerId) => {
    invalidateOptions();
    setDraft((current) => withSmsProviderDefaults(definitions, { ...current, selectedProviderId: providerId }));
    setError("");
  }, [definitions, invalidateOptions]);
  const updateField = useCallback((values) => {
    invalidateOptions();
    setError("");
    const providerId = draftProvider.id;
    setDraft((current) => ({
      ...current,
      configs: {
        ...(current.configs || {}),
        [providerId]: (() => {
          const previous = current.configs?.[providerId] || {};
          const next = { ...previous, ...values };
          if (providerId === "smsbower"
            && (Object.hasOwn(values, "apiKey") || Object.hasOwn(values, "service"))) {
            const previousApiKey = String(previous.apiKey || "").trim();
            const nextApiKey = String(next.apiKey || "").trim();
            const previousService = String(previous.service || "dr").trim().toLowerCase();
            const nextService = String(next.service || "dr").trim().toLowerCase();
            if (previousApiKey !== nextApiKey || previousService !== nextService) {
              // 价格由账号、服务和国家共同决定；任一项改变都必须重新查询，
              // 避免把旧账号的价格上限带到新账号。
              delete next.country;
              delete next.maxPrice;
              delete next.countryLabel;
              delete next.routes;
            }
          }
          return next;
        })(),
      },
    }));
  }, [draftProvider.id, invalidateOptions]);
  const selectPriceOptions = useCallback((selectedOptions) => {
    setError("");
    const providerId = draftProvider.id;
    const routes = (Array.isArray(selectedOptions) ? selectedOptions : [])
      .map((option, index) => ({
        country: String(option.country),
        countryLabel: formatSmsCountryName(option),
        minPrice: option.minPrice && Number(option.minPrice) > 0 ? String(option.minPrice) : "",
        maxPrice: String(option.maxPrice ?? option.price),
        priority: index + 1,
        enabled: true,
      }))
      .filter((route) => /^\d{1,5}$/.test(route.country)
        && /^\d+(?:\.\d{1,6})?$/.test(route.maxPrice)
        && Number(route.maxPrice) > 0);
    const first = routes[0];
    setDraft((current) => ({
      ...current,
      configs: {
        ...current.configs,
        [providerId]: {
          ...current.configs[providerId],
          routes,
          ...(first ? {
            country: first.country,
            maxPrice: first.maxPrice,
            countryLabel: first.countryLabel,
          } : { country: "", maxPrice: "", countryLabel: "" }),
        },
      },
    }));
  }, [draftProvider.id]);

  const loadOptions = useCallback(async () => {
    const activeSource = allowDefault
      ? (open ? draftSource : persistedSource)
      : "personal";
    const providerId = activeSource === "personal" ? draftProvider.id : features.smsProviderId;
    const provider = definitions.find((item) => item.id === providerId);
    if (!provider?.optionsEndpoint) return;
    const config = activeSource === "personal"
      ? draftProvider.config
      : {};
    setLoading(true);
    setError("");
    setOptionsError("");
    optionsRequest.current?.abort();
    const controller = new AbortController();
    optionsRequest.current = controller;
    try {
      const data = await consoleJson(provider.optionsEndpoint, {
        method: "POST",
        body: JSON.stringify({
          integrations: {
            sms: activeSource === "personal"
              ? { source: "personal", config: { providerId, config } }
              : { source: "default" },
          },
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || optionsRequest.current !== controller) return;
      const nextOptions = Array.isArray(data.options) ? data.options : [];
      setOptions(nextOptions);
      setOptionsQueried(true);
    } catch (requestError) {
      if (controller.signal.aborted || optionsRequest.current !== controller) return;
      setOptionsQueried(true);
      setOptionsError(requestError.message);
    } finally {
      if (optionsRequest.current === controller) {
        optionsRequest.current = null;
        setLoading(false);
      }
    }
  }, [allowDefault, definitions, draftProvider.config, draftSource, features.smsProviderId, open, persistedSource]);

  const save = useCallback((event) => {
    event.preventDefault();
    try {
      if (allowDefault && draftSource === "default") {
        writePersonalSettings(scope, { sms: { source: "default", config: storedSettings } });
        closeSettings();
        return;
      }
      const provider = resolveSmsProvider(definitions, draft);
      if (!provider.definition) return setError("请选择接码平台");
      let configToSave = { ...provider.config };
      if (provider.id === "smsbower") {
        const routes = normalizeSmsBowerRoutes(configToSave);
        if (!routes.length && !hasSmsBowerPriceSnapshot(configToSave)) {
          return setError("请先查询实时价格并至少选择一个国家价格档位");
        }
        if (routes.length) {
          configToSave = {
            ...configToSave,
            routes,
            country: routes[0].country,
            maxPrice: routes[0].maxPrice,
            countryLabel: routes[0].countryLabel,
          };
        }
      }
      const missing = (provider.definition.fields || []).find(
        (field) => field.required !== false && !String(configToSave[field.key] || "").trim(),
      );
      if (missing) return setError(`请填写${missing.label}`);
      if (provider.customEntries?.error) return setError(provider.customEntries.error);
      writePersonalSettings(scope, {
        sms: {
          source: "personal",
          config: withSmsProviderDefaults(definitions, {
            ...draft,
            configs: { ...(draft.configs || {}), [provider.id]: configToSave },
          }),
        },
      });
      closeSettings();
    } catch (saveError) {
      setError(saveError.message);
    }
  }, [allowDefault, closeSettings, definitions, draft, draftSource, scope, storedSettings]);

  const selectedIntegration = useMemo(() => {
    const selected = integration;
    return selected.source === "personal" ? {
      source: "personal",
      config: {
        providerId: storedSettings.selectedProviderId,
        config: storedSettings.configs?.[storedSettings.selectedProviderId] || {},
      },
    } : selected;
  }, [integration, storedSettings]);
  const personalConfigured = hasPersonalConfig(personal, "sms", { allowDefault });
  return {
    smsDefinitions: definitions,
    smsSettings: source === "personal" ? storedSettings : { selectedProviderId: activeProvider.id, configs: {} },
    activeSmsProvider: activeProvider,
    draftSmsProvider: draftProvider,
    smsOptions: options,
    smsLoading: loading,
    smsOptionsQueried: optionsQueried,
    smsOptionsError: optionsError,
    smsError: error,
    smsOpen: open,
    smsSource: source,
    smsDefaultConfigured: allowDefault && features.smsConfigured === true,
    smsPersonalConfigured: personalConfigured,
    smsIntegration: selectedIntegration,
    setSmsOpen,
    setSmsSource: setSource,
    clearSmsPersonal: clearPersonal,
    openSms: openSettings,
    updateSmsProvider: updateProvider,
    updateSmsField: updateField,
    selectSmsPriceOptions: selectPriceOptions,
    loadSmsOptions: loadOptions,
    saveSms: save,
  };
}
