import { useCallback, useEffect, useRef, useState } from "react";
import { consoleJson } from "../../api/console-client.mjs";
import { DEFAULT_MONITOR_STATUS, normalizeMonitorStatus } from "../model/settings.mjs";

export function useMonitorPolling({ ready, enabled, intervalMs = 5_000 }) {
  const [status, setStatus] = useState(DEFAULT_MONITOR_STATUS);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const checkRequestRef = useRef({ id: 0, controller: null });

  const load = useCallback(async ({ signal } = {}) => {
    const data = await consoleJson("/api/sub2api/monitor", { signal });
    if (!signal?.aborted) {
      setStatus(normalizeMonitorStatus(data));
      setError("");
    }
    return data;
  }, []);

  const checkNow = useCallback(async () => {
    if (!ready || !enabled || !status.enabled || checking || checkRequestRef.current.controller) return null;
    const requestId = checkRequestRef.current.id + 1;
    const controller = new AbortController();
    checkRequestRef.current = { id: requestId, controller };
    setChecking(true);
    setError("");
    try {
      const data = await consoleJson("/api/sub2api/monitor/check", {
        method: "POST",
        signal: controller.signal,
      });
      if (controller.signal.aborted || checkRequestRef.current.id !== requestId) return null;
      setStatus(normalizeMonitorStatus(data));
      setError("");
      return data;
    } catch (error) {
      if (controller.signal.aborted || checkRequestRef.current.id !== requestId) return null;
      setError(error.message);
      throw error;
    } finally {
      if (checkRequestRef.current.id === requestId) {
        checkRequestRef.current.controller = null;
        setChecking(false);
      }
    }
  }, [checking, enabled, ready, status.enabled]);

  useEffect(() => () => {
    checkRequestRef.current.controller?.abort();
    checkRequestRef.current = {
      id: checkRequestRef.current.id + 1,
      controller: null,
    };
  }, []);

  useEffect(() => {
    if (!ready || !enabled) {
      checkRequestRef.current.controller?.abort();
      checkRequestRef.current = { id: checkRequestRef.current.id + 1, controller: null };
      setStatus(DEFAULT_MONITOR_STATUS);
      setChecking(false);
      setError("");
      return undefined;
    }
    const controller = new AbortController();
    let stopped = false;
    let timer = null;
    const poll = async () => {
      try {
        await load({ signal: controller.signal });
      } catch (error) {
        if (!stopped && !controller.signal.aborted) setError(error.message);
      } finally {
        if (!stopped && !controller.signal.aborted) {
          timer = globalThis.setTimeout(poll, intervalMs);
        }
      }
    };
    void poll();
    return () => {
      stopped = true;
      controller.abort();
      if (timer !== null) globalThis.clearTimeout(timer);
    };
  }, [enabled, intervalMs, load, ready]);

  return { status, setStatus, checking, error, setError, load, checkNow };
}
