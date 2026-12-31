import { useCallback, useEffect, useMemo, useState } from "react";
import { buildMailRequestConfig, formatMailRequestSummary, normalizeMailRequestSettings } from "../model/settings.mjs";
import {
  hasPersonalConfig,
  personalIntegration,
  usePersonalSettings,
  writePersonalSettings,
} from "../../personal-settings.mjs";

export function useMailSettings({ features = {}, scope, isAdmin = false }) {
  const allowDefault = isAdmin === true;
  const personal = usePersonalSettings(scope);
  const integration = useMemo(
    () => personalIntegration(personal, "mail", { allowDefault }),
    [allowDefault, personal],
  );
  const storedPersonalConfig = personal?.mail?.config
    && typeof personal.mail.config === "object"
    && (allowDefault || personal.mail.source === "personal")
    ? personal.mail.config
    : {};
  const storedConfig = normalizeMailRequestSettings(storedPersonalConfig);
  const defaultSettings = useMemo(() => normalizeMailRequestSettings({
    method: features.mailMethod || "GET",
  }), [features.mailMethod]);
  const persistedSource = integration.source;
  const [draft, setDraft] = useState(storedConfig);
  const [draftSource, setDraftSource] = useState(persistedSource);
  const [open, setOpen] = useState(false);
  const [localError, setLocalError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      setDraft(storedConfig);
      setDraftSource(persistedSource);
    }
  }, [
    open,
    persistedSource,
    storedConfig.method,
    storedConfig.url,
    storedConfig.headersText,
    storedConfig.detailUrl,
    storedConfig.messagesPath,
  ]);
  useEffect(() => {
    setOpen(false);
    setDraft(storedConfig);
    setDraftSource(persistedSource);
    setLocalError("");
  }, [allowDefault, scope]);

  const source = allowDefault
    ? (open ? draftSource : persistedSource)
    : "personal";
  const effective = persistedSource === "personal" ? storedConfig : defaultSettings;
  const openSettings = useCallback(() => {
    setDraft(storedConfig);
    setDraftSource(persistedSource);
    setLocalError("");
    setOpen(true);
  }, [persistedSource, storedConfig]);
  const closeSettings = useCallback(() => {
    setLocalError("");
    setOpen(false);
  }, []);
  const setMailOpen = useCallback((nextOpen) => {
    if (nextOpen) openSettings();
    else closeSettings();
  }, [closeSettings, openSettings]);
  const updateDraft = useCallback((nextDraft) => {
    setLocalError("");
    setDraft((current) => typeof nextDraft === "function"
      ? nextDraft(current)
      : { ...current, ...nextDraft });
  }, []);
  const setSource = useCallback((nextSource) => {
    setDraftSource(allowDefault && nextSource === "default" ? "default" : "personal");
    setLocalError("");
  }, [allowDefault]);
  const clearPersonal = useCallback(() => {
    try {
      writePersonalSettings(scope, { mail: { source: "personal", config: {} } });
      setDraft(normalizeMailRequestSettings({}));
      setDraftSource("personal");
      setLocalError("");
    } catch (error) {
      setLocalError(error.message);
    }
  }, [scope]);
  const save = useCallback((event) => {
    event.preventDefault();
    setSaving(true);
    try {
      if (allowDefault && draftSource === "default") {
        writePersonalSettings(scope, { mail: { source: "default", config: storedPersonalConfig } });
        closeSettings();
        return;
      }
      const config = buildMailRequestConfig(draft);
      writePersonalSettings(scope, {
        mail: { source: "personal", config },
      });
      setDraft(normalizeMailRequestSettings(config));
      setDraftSource("personal");
      closeSettings();
    } catch (error) {
      setLocalError(error.message);
    } finally {
      setSaving(false);
    }
  }, [allowDefault, closeSettings, draft, draftSource, scope, storedPersonalConfig]);

  const personalConfigured = hasPersonalConfig(personal, "mail", { allowDefault });
  const selectedSummary = source === "personal"
    ? personalConfigured
      ? formatMailRequestSummary(storedConfig)
      : "本机未配置 · 支持手动输入验证码"
    : features.mailConfigured ? `管理员后台默认 · ${formatMailRequestSummary(defaultSettings)}` : "管理员后台未配置";

  return {
    mailSettings: effective,
    mailDraft: draft,
    mailSource: source,
    mailDefaultConfigured: allowDefault && features.mailConfigured === true,
    mailPersonalConfigured: personalConfigured,
    mailOpen: open,
    mailError: localError,
    mailSaving: saving,
    mailSummary: selectedSummary,
    mailIntegration: integration,
    openMail: openSettings,
    setMailOpen,
    setMailDraft: updateDraft,
    setMailSource: setSource,
    clearMailPersonal: clearPersonal,
    saveMail: save,
    formatMailRequestSummary,
  };
}
