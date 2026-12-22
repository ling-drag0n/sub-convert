import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { consoleJson } from "../../api/console-client.mjs";
import {
  hasPersonalConfig,
  personalIntegration,
  usePersonalSettings,
  writePersonalSettings,
} from "../../personal-settings.mjs";
import { resolveSmsProvider, withSmsProviderDefaults } from "../model/settings.mjs";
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
  const optionsRequest = useRef(null);
  const invalidateOptions = useCallback(() => {
    optionsRequest.current?.abort();
    optionsRequest.current = null;
    setLoading(false);
    setOptions([]);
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
    const providerId = draftProvider.id;
    setDraft((current) => ({
      ...current,
      configs: {
        ...(current.configs || {}),
        [providerId]: { ...(current.configs?.[providerId] || {}), ...values },
      },
    }));
  }, [draftProvider.id, invalidateOptions]);
  const selectPriceOption = useCallback((option) => {
    const providerId = draftProvider.id;
    setDraft((current) => ({
      ...current,
      configs: {
        ...current.configs,
        [providerId]: {
          ...current.configs[providerId],
          country: option.country,
          maxPrice: String(option.price),
          countryLabel: formatSmsCountryName(option),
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
      const current = draftProvider.config.maxPrice
        ? nextOptions.find((option) => option.country === draftProvider.config.country) || nextOptions[0]
        : nextOptions[0];
      if (current) selectPriceOption(current);
    } catch (requestError) {
      if (controller.signal.aborted || optionsRequest.current !== controller) return;
      setOptions([]);
      setError(requestError.message);
    } finally {
      if (optionsRequest.current === controller) {
        optionsRequest.current = null;
        setLoading(false);
      }
    }
  }, [allowDefault, definitions, draftProvider.config, draftSource, features.smsProviderId, open, persistedSource, selectPriceOption]);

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
      const missing = (provider.definition.fields || []).find(
        (field) => field.required !== false && !String(provider.config[field.key] || "").trim(),
      );
      if (missing) return setError(`请填写${missing.label}`);
      if (provider.customEntries?.error) return setError(provider.customEntries.error);
      writePersonalSettings(scope, {
        sms: { source: "personal", config: withSmsProviderDefaults(definitions, draft) },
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
    selectSmsPriceOption: selectPriceOption,
    loadSmsOptions: loadOptions,
    saveSms: save,
  };
}
