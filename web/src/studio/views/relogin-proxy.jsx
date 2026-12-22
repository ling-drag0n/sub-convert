import React, { useCallback, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { ensureConsoleSession, getAccessSnapshot, subscribeAccess } from "../../api/console-client.mjs";
import { AuthorizationProxyInput } from "../../ui/AuthorizationProxyInput.jsx";
import { readPersonalSettings, usePersonalSettings, writePersonalSettings } from "../../personal-settings.mjs";
import { Feedback } from "../../ui/Feedback.jsx";

function ReloginProxy({ scope, access, active, disabled, error, reportError }) {
  const personal = usePersonalSettings(scope);
  const value = String(personal.proxyUrl || "");
  const workspaceReady = ["guest", "key", "admin"].includes(access.identity?.kind);
  useEffect(() => {
    if (!active || access.identity?.kind !== "visitor") return;
    const controller = new AbortController();
    // 先确定工作区，再允许填写；不把匿名输入迁移到另一个身份。
    ensureConsoleSession({ signal: controller.signal }).catch((sessionError) => {
      if (!controller.signal.aborted && sessionError.name !== "AbortError") reportError(sessionError.message);
    });
    return () => controller.abort();
  }, [access.identity, active, reportError]);
  const onChange = useCallback((next) => {
    try {
      writePersonalSettings(scope, { proxyUrl: next });
      reportError("");
    } catch (writeError) {
      reportError(writeError.message);
    }
  }, [reportError, scope]);
  return (
    <div className="relogin-proxy-mount">
      <AuthorizationProxyInput
        inline
        value={value}
        features={access.features || {}}
        disabled={disabled || !active || !workspaceReady}
        onChange={onChange}
      />
      {error && <Feedback tone="danger" message={error} onClose={() => reportError("")} />}
    </div>
  );
}

export function mountReloginProxy(host) {
  const root = createRoot(host);
  let scope = identityScope();
  let access = getAccessSnapshot() || { features: {}, identity: {} };
  let active = false;
  let disabled = false;
  let error = "";
  let disposed = false;
  const reportError = (message) => {
    error = message;
    render();
  };
  const render = () => {
    if (disposed) return;
    root.render(<ReloginProxy
      key={scope}
      scope={scope}
      access={access}
      active={active}
      disabled={disabled}
      error={error}
      reportError={reportError}
    />);
  };
  const unsubscribe = subscribeAccess(() => {
    const next = identityScope();
    scope = next;
    access = getAccessSnapshot() || { features: {}, identity: {} };
    error = "";
    render();
  });
  render();
  return {
    get value() {
      return String(readPersonalSettings(scope).proxyUrl || "");
    },
    clear() {
      try {
        writePersonalSettings(scope, { proxyUrl: "" });
        error = "";
        render();
      } catch (writeError) {
        error = writeError.message;
        render();
      }
    },
    setDisabled(next) {
      if (disabled === next) return;
      disabled = next;
      render();
    },
    setActive(next) {
      if (active === next) return;
      active = next;
      render();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      root.unmount();
    },
  };
}

function identityScope() {
  const identity = getAccessSnapshot()?.identity || {};
  return `${identity.kind}:${identity.scope || identity.id || ""}`;
}
