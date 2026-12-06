import { useCallback, useEffect, useRef, useState } from "react";
import { bootstrapConsole, consoleJson } from "../../api/console-client.mjs";
import { buildMailRequestConfig, formatMailRequestSummary, normalizeMailRequestSettings } from "../model/settings.mjs";

function fromAdminSettings(value) {
  const mail = value?.integrations?.mail && typeof value.integrations.mail === "object"
    ? value.integrations.mail
    : {};
  const headersConfigured = mail.headers?.configured === true;
  const normalized = normalizeMailRequestSettings({
    method: mail.method,
    url: mail.url,
    headersText: headersConfigured ? "" : "{}",
  });
  return {
    ...normalized,
    headersText: headersConfigured ? "" : normalized.headersText,
    headersConfigured,
  };
}

function adminSettingsPayload(settings) {
  const config = buildMailRequestConfig(settings);
  return {
    integrations: {
      mail: {
        method: config.method,
        url: config.url,
        ...(settings.headersText.trim() ? { headers: config.headers } : {}),
      },
    },
  };
}

export function useMailSettings({ ready, isAdmin = false, setError }) {
  const [settings, setSettings] = useState(() => normalizeMailRequestSettings({}));
  const [draft, setDraft] = useState(() => normalizeMailRequestSettings({}));
  const [open, setOpen] = useState(false);
  const [localError, setLocalError] = useState("");
  const [saving, setSaving] = useState(false);
  const saveRequestRef = useRef({ id: 0, controller: null });

  useEffect(() => {
    if (!ready || !isAdmin) return undefined;
    const controller = new AbortController();
    void consoleJson("/api/admin/settings", { signal: controller.signal, ensureSession: false })
      .then((data) => {
        if (!controller.signal.aborted) setSettings(fromAdminSettings(data));
      })
      .catch((requestError) => {
        if (!controller.signal.aborted) setError(requestError.message);
      });
    return () => {
      controller.abort();
    };
  }, [isAdmin, ready, setError]);

  const invalidateSaveRequest = useCallback(() => {
    saveRequestRef.current.controller?.abort();
    saveRequestRef.current = {
      id: saveRequestRef.current.id + 1,
      controller: null,
    };
    setSaving(false);
  }, []);

  const openSettings = useCallback(() => {
    invalidateSaveRequest();
    setDraft({ ...settings });
    setLocalError("");
    setOpen(true);
  }, [invalidateSaveRequest, settings]);

  const closeSettings = useCallback(() => {
    invalidateSaveRequest();
    setLocalError("");
    setOpen(false);
  }, [invalidateSaveRequest]);

  const setMailOpen = useCallback((nextOpen) => {
    if (nextOpen) openSettings();
    else closeSettings();
  }, [closeSettings, openSettings]);

  const updateDraft = useCallback((nextDraft) => {
    invalidateSaveRequest();
    setDraft(nextDraft);
  }, [invalidateSaveRequest]);

  const save = useCallback(async (event) => {
    event.preventDefault();
    if (!isAdmin) {
      setLocalError("收码平台配置由管理员统一管理");
      return;
    }
    try {
      buildMailRequestConfig(draft);
    } catch (requestError) {
      setLocalError(requestError.message);
      return;
    }
    const requestId = saveRequestRef.current.id + 1;
    const controller = new AbortController();
    saveRequestRef.current = { id: requestId, controller };
    setSaving(true);
    setLocalError("");
    try {
      const saved = await consoleJson("/api/admin/settings", {
        method: "PATCH",
        ensureSession: false,
        body: JSON.stringify(adminSettingsPayload({ ...draft, headersText: draft.headersText })),
        signal: controller.signal,
      });
      if (controller.signal.aborted || saveRequestRef.current.id !== requestId) return;
      setSettings(fromAdminSettings(saved));
      await bootstrapConsole({ force: true, signal: controller.signal });
      closeSettings();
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
  }, [closeSettings, draft, isAdmin, settings]);

  useEffect(() => () => {
    saveRequestRef.current.controller?.abort();
    saveRequestRef.current = {
      id: saveRequestRef.current.id + 1,
      controller: null,
    };
  }, []);

  return {
    mailSettings: settings,
    mailDraft: draft,
    mailOpen: open,
    setMailOpen,
    mailError: localError,
    mailSaving: saving,
    openMail: openSettings,
    setMailDraft: updateDraft,
    saveMail: save,
    formatMailRequestSummary,
  };
}
