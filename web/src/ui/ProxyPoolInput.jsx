import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ClipboardList, LoaderCircle, Play, RotateCcw, X } from "lucide-react";
import { consoleJson } from "../api/console-client.mjs";
import {
  normalizeProxyPoolText,
  parseProxyPool,
  proxyHasSid,
  proxyLabel,
} from "../../../shared/proxy-pool.mjs";
import { Feedback } from "./Feedback.jsx";
import "./proxy-pool.css";

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "代理列表格式不正确");
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

function probeSummary(results) {
  const items = Array.isArray(results) ? results : [];
  const passed = items.filter((item) => item?.ok === true).length;
  return `${passed}/${items.length} 条代理可用`;
}

export function ProxyPoolInput({
  value = "",
  onChange,
  configured = false,
  disabled = false,
  allowProbe = false,
  label = "代理地址",
  placeholder = "http://user:pass@host:port\n或每行一条代理",
  compact = false,
  defaultOpen = false,
  inline = false,
}) {
  const [detailsOpen, setDetailsOpen] = useState(defaultOpen);
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeResult, setProbeResult] = useState(null);
  const [probeError, setProbeError] = useState("");
  const probeController = useRef(null);
  const mounted = useRef(true);
  const parsed = useMemo(() => {
    try {
      return { pool: parseProxyPool(value), error: "" };
    } catch (error) {
      return { pool: [], error: errorMessage(error) };
    }
  }, [value]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      probeController.current?.abort();
    };
  }, []);

  useEffect(() => {
    probeController.current?.abort();
    probeController.current = null;
    setProbeBusy(false);
    setProbeResult(null);
    setProbeError("");
  }, [value]);

  function handleChange(event) {
    onChange?.(event.target.value);
  }

  function formatLocally() {
    if (parsed.error || !parsed.pool.length) return;
    onChange?.(normalizeProxyPoolText(parsed.pool));
  }

  async function probe() {
    if (probeBusy) return;
    setProbeError("");
    setProbeResult(null);
    if (parsed.error) {
      setProbeError(parsed.error);
      setDetailsOpen(true);
      return;
    }
    const controller = new AbortController();
    probeController.current = controller;
    setProbeBusy(true);
    setDetailsOpen(true);
    try {
      const body = String(value || "").trim() ? { text: String(value) } : {};
      const data = await consoleJson("/api/admin/proxy-pool/check", {
        method: "POST",
        ensureSession: false,
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      if (!mounted.current || controller.signal.aborted) return;
      const results = Array.isArray(data?.results) ? data.results : [];
      setProbeResult({
        results,
        summary: probeSummary(results),
        failedCount: results.filter((item) => item?.ok !== true).length,
      });
    } catch (error) {
      if (!mounted.current || isAbortError(error)) return;
      setProbeError(errorMessage(error));
    } finally {
      if (probeController.current === controller) {
        probeController.current = null;
        if (mounted.current) setProbeBusy(false);
      }
    }
  }

  function cancelProbe() {
    probeController.current?.abort();
    setProbeBusy(false);
  }

  const count = parsed.pool.length;
  const sidCount = parsed.pool.filter((proxy) => proxyHasSid(proxy)).length;
  const summary = count
    ? `${count} 条代理 · ${sidCount} 条带 {sid}`
    : configured
      ? "已配置默认代理 · 留空保持"
      : "未配置代理";

  return (
    <div className={`proxy-pool-input${compact ? " proxy-pool-input--compact" : ""}${inline ? " proxy-pool-input--inline" : ""}`}>
      <details open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
        <summary className="proxy-pool-summary">
          <span className="proxy-pool-summary-main">
            {!inline && <ClipboardList size={15} aria-hidden="true" />}
            <strong>{label}</strong>
            <span>{summary}</span>
          </span>
          <ChevronDown size={15} aria-hidden="true" />
        </summary>
        <div className="proxy-pool-body">
          <textarea
            value={value || ""}
            onChange={handleChange}
            disabled={disabled}
            placeholder={placeholder}
            aria-label={label}
            spellCheck="false"
            autoComplete="new-password"
          />
          <p className="proxy-pool-help">
            支持 http、https、socks5、socks5h；可填 HOST:PORT、HOST:PORT:USER:PASS 或
            USER:PASS@HOST:PORT，一行一条。
          </p>
          <p className="proxy-pool-policy">
            单代理共用同一代理；多代理均匀轮询；<code>{"{sid}"}</code> 每次 Attempt 生成一次新会话，
            不是每个 HTTP 请求。
          </p>
          <div className="proxy-pool-actions">
            <button
              type="button"
              className="proxy-pool-button"
              onClick={formatLocally}
              disabled={disabled || !count || Boolean(parsed.error)}
            >
              <RotateCcw size={14} aria-hidden="true" />整理格式
            </button>
            {allowProbe && (
              probeBusy ? (
                <button type="button" className="proxy-pool-button" onClick={cancelProbe}>
                  <X size={14} aria-hidden="true" />取消测活
                </button>
              ) : (
                <button
                  type="button"
                  className="proxy-pool-button proxy-pool-button--primary"
                  onClick={probe}
                  disabled={disabled || Boolean(parsed.error) || (!count && !configured)}
                >
                  <Play size={14} aria-hidden="true" />测活
                </button>
              )
            )}
            {probeBusy && (
              <span className="proxy-pool-busy" role="status">
                <LoaderCircle className="proxy-pool-spin" size={14} aria-hidden="true" />正在测活
              </span>
            )}
          </div>
          {parsed.error && <Feedback message={parsed.error} />}
          {probeError && <Feedback message={probeError} onClose={() => setProbeError("")} />}
          {probeResult && (
            <div className="proxy-pool-results" aria-live="polite">
              <Feedback
                tone={probeResult.failedCount ? "warning" : "ok"}
                message={`${probeResult.summary}；仅显示地址标签，不回显凭据`}
              />
              {probeResult.results.map((item, index) => (
                <div className={`proxy-pool-result${item?.ok ? " is-ok" : " is-failed"}`} key={`${item?.index ?? index}-${item?.label || index}`}>
                  <span>{item?.label || proxyLabel(parsed.pool[item?.index ?? index] || "")}</span>
                  <span>
                    {item?.ok
                      ? `${item.status ? `HTTP ${item.status}` : "可用"}${item.latencyMs != null ? ` · ${item.latencyMs}ms` : ""}${item.ip ? ` · ${item.ip}` : ""}`
                      : item?.error || "测活失败"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
