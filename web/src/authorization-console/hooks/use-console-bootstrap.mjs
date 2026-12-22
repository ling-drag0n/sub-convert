import { useCallback, useEffect, useState } from "react";
import { ensureConsoleSession, subscribeAccess } from "../../api/console-client.mjs";

function visibleFeatures(data) {
  const features = { ...(data?.features || {}) };
  const modules = data?.modules || {};
  const enabled = (id) => modules[id] === true;
  if (!enabled("authorization")) {
    features.retry = false;
    features.forceRelogin = false;
    features.promotions = false;
  }
  if (!enabled("token_refresh")) features.regenerate = false;
  if (!enabled("probe")) features.probe = false;
  if (!enabled("online_mfa")) features.onlineMfa = false;
  if (!enabled("account_setup")) {
    features.totpSetup = false;
    features.passwordAdd = false;
  }
  if (!enabled("sms")) features.smsProviders = [];
  if (!enabled("sub2api_upload")) features.sub2apiUpload = false;
  return features;
}

export function useConsoleBootstrap() {
  const [state, setState] = useState({
    ready: false,
    loading: true,
    features: {},
    identity: { kind: "visitor" },
    modules: {},
    limits: {},
    csrf: "",
    policyVersion: 0,
    error: "",
  });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true, error: "" }));
    ensureConsoleSession({ signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setState({
          ready: true,
          loading: false,
          features: visibleFeatures(data),
          identity: data.identity || { kind: "visitor" },
          modules: data.modules || {},
          limits: data.limits || {},
          csrf: data.csrf || "",
          policyVersion: data.policyVersion || 0,
          error: "",
        });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setState({
          ready: false,
          loading: false,
          features: {},
          identity: { kind: "visitor" },
          modules: {},
          limits: {},
          csrf: "",
          policyVersion: 0,
          error: error.message,
        });
      });
    return () => controller.abort();
  }, [attempt]);

  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  useEffect(() => subscribeAccess((data) => {
    setState((current) => ({
      ...current,
      ready: true,
      loading: false,
      features: visibleFeatures(data),
      identity: data.identity || { kind: "visitor" },
      modules: data.modules || {},
      limits: data.limits || {},
      csrf: data.csrf || "",
      policyVersion: data.policyVersion || 0,
    }));
  }), []);

  return { ...state, retry };
}
