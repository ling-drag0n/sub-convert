import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Clipboard,
  Download,
  FileText,
  LoaderCircle,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { consoleJson } from "../api/console-client.mjs";
import { saveDownloadResponse } from "../authorization-console/adapters/downloads.mjs";
import { Feedback } from "./Feedback.jsx";
import "./job-logs.css";

const POLL_INTERVAL_MS = 1_200;

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error || "日志读取失败");
}

export function JobLogs({
  jobId,
  active = true,
  allowClear = false,
  ensureSession = true,
}) {
  const [logs, setLogs] = useState("");
  const [state, setState] = useState("loading");
  const [error, setError] = useState("");
  const [action, setAction] = useState("");
  const [copied, setCopied] = useState(false);
  const controllerRef = useRef(null);
  const timerRef = useRef(null);
  const copyTimerRef = useRef(null);
  const sequenceRef = useRef(0);
  const mountedRef = useRef(false);
  const inFlightRef = useRef(false);
  const readLogsRef = useRef(null);

  const stopPending = useCallback(() => {
    globalThis.clearTimeout(timerRef.current);
    timerRef.current = null;
    controllerRef.current?.abort();
    controllerRef.current = null;
    inFlightRef.current = false;
  }, []);

  const schedulePoll = useCallback((sequence) => {
    if (!active || !mountedRef.current || sequence !== sequenceRef.current) return;
    globalThis.clearTimeout(timerRef.current);
    timerRef.current = globalThis.setTimeout(() => {
      timerRef.current = null;
      void readLogsRef.current?.("poll");
    }, POLL_INTERVAL_MS);
  }, [active]);

  const readLogs = useCallback(async (kind = "manual") => {
    if (!jobId || inFlightRef.current) return;
    const sequence = ++sequenceRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    inFlightRef.current = true;
    if (kind !== "poll") {
      setAction(kind);
      setError("");
      setState((current) => current === "ready" ? current : "loading");
    }
    try {
      const data = await consoleJson(`/api/jobs/${encodeURIComponent(jobId)}/logs`, {
        ensureSession,
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted || sequence !== sequenceRef.current) return;
      setLogs(typeof data?.logs === "string" ? data.logs : "");
      setState("ready");
      setError("");
    } catch (requestError) {
      if (!mountedRef.current || controller.signal.aborted || sequence !== sequenceRef.current) return;
      setState("error");
      if (!isAbortError(requestError)) setError(errorMessage(requestError));
    } finally {
      if (controllerRef.current !== controller) return;
      controllerRef.current = null;
      inFlightRef.current = false;
      if (kind !== "poll" && mountedRef.current) setAction("");
      schedulePoll(sequence);
    }
  }, [ensureSession, jobId, schedulePoll]);
  readLogsRef.current = readLogs;

  useEffect(() => {
    mountedRef.current = true;
    stopPending();
    setLogs("");
    setState("loading");
    setError("");
    setCopied(false);
    if (jobId) void readLogs("initial");
    return () => {
      mountedRef.current = false;
      sequenceRef.current += 1;
      globalThis.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
      stopPending();
    };
  }, [jobId, readLogs, stopPending]);

  useEffect(() => {
    if (!active) {
      globalThis.clearTimeout(timerRef.current);
      timerRef.current = null;
      return undefined;
    }
    if (mountedRef.current && jobId && !inFlightRef.current) {
      void readLogs("poll");
    }
    return undefined;
  }, [active, jobId, readLogs]);

  async function copyLogs() {
    if (!logs) return;
    try {
      if (!globalThis.navigator?.clipboard?.writeText) {
        throw new Error("当前浏览器不支持剪贴板，请手动选择日志复制");
      }
      await globalThis.navigator.clipboard.writeText(logs);
      setCopied(true);
      globalThis.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = globalThis.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1_500);
    } catch (copyError) {
      setError(`复制失败：${errorMessage(copyError)}`);
    }
  }

  async function downloadLogs() {
    if (!logs || action) return;
    setAction("download");
    setError("");
    try {
      const filename = `job-${jobId || "unknown"}-logs.txt`;
      const response = new Response(
        new Blob([logs], { type: "text/plain;charset=utf-8" }),
        {
          headers: {
            "content-disposition": `attachment; filename="${filename}"`,
          },
        },
      );
      await saveDownloadResponse(response, filename);
    } catch (downloadError) {
      if (mountedRef.current) setError(`导出失败：${errorMessage(downloadError)}`);
    } finally {
      if (mountedRef.current) setAction("");
    }
  }

  async function clearLogs() {
    if (!allowClear || action || !jobId) return;
    const confirmed = globalThis.confirm(
      "确定清空这条任务当前已保存的服务端日志吗？\n不会删除任务、授权结果或凭据；任务运行中产生的新日志仍会继续出现。",
    );
    if (!confirmed) return;
    stopPending();
    const sequence = ++sequenceRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    inFlightRef.current = true;
    setAction("clear");
    setError("");
    try {
      const data = await consoleJson(`/api/jobs/${encodeURIComponent(jobId)}/logs`, {
        method: "DELETE",
        ensureSession,
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted || sequence !== sequenceRef.current) return;
      setLogs(typeof data?.logs === "string" ? data.logs : "");
      setState("ready");
    } catch (requestError) {
      if (!mountedRef.current || controller.signal.aborted || sequence !== sequenceRef.current) return;
      setError(errorMessage(requestError));
      setState("error");
    } finally {
      if (controllerRef.current !== controller) return;
      controllerRef.current = null;
      inFlightRef.current = false;
      if (mountedRef.current) setAction("");
      schedulePoll(sequence);
    }
  }

  const busy = Boolean(action);
  const loading = state === "loading" && !logs;
  return (
    <section className="job-logs" aria-label="协议日志">
      <header className="job-logs__header">
        <div className="job-logs__title">
          <FileText size={15} aria-hidden="true" />
          <strong>协议日志</strong>
          {active && <span className="job-logs__live">实时</span>}
        </div>
        <div className="job-logs__actions">
          <button
            type="button"
            className="job-logs__button"
            onClick={() => {
              stopPending();
              void readLogs("manual");
            }}
            disabled={busy}
            aria-label="刷新协议日志"
          >
            <RefreshCw size={14} aria-hidden="true" />刷新
          </button>
          <button
            type="button"
            className="job-logs__button"
            onClick={() => void copyLogs()}
            disabled={busy || !logs}
            aria-label="复制协议日志"
          >
            {copied ? <Check size={14} aria-hidden="true" /> : <Clipboard size={14} aria-hidden="true" />}
            {copied ? "已复制" : "复制"}
          </button>
          <button
            type="button"
            className="job-logs__button"
            onClick={downloadLogs}
            disabled={busy || !logs}
            aria-label="导出协议日志"
          >
            <Download size={14} aria-hidden="true" />导出
          </button>
          {allowClear && (
            <button
              type="button"
              className="job-logs__button job-logs__button--danger"
              onClick={() => void clearLogs()}
              disabled={busy || !logs}
              aria-label="清空服务端协议日志"
            >
              <Trash2 size={14} aria-hidden="true" />清空
            </button>
          )}
        </div>
      </header>

      {error && (
        <Feedback
          message={error}
          onClose={() => setError("")}
          actions={(
            <button
              type="button"
              className="job-logs__retry"
              onClick={() => {
                stopPending();
                void readLogs("manual");
              }}
            >重试</button>
          )}
        />
      )}

      <div
        className={`job-logs__viewport${loading ? " is-loading" : ""}`}
        tabIndex="0"
        role="log"
        aria-live={active ? "polite" : "off"}
        aria-busy={loading}
        aria-label="协议日志内容"
      >
        {loading ? (
          <div className="job-logs__empty" role="status">
            <LoaderCircle className="job-logs__spin" size={16} aria-hidden="true" />
            <span>正在读取日志…</span>
          </div>
        ) : logs ? (
          <pre>{logs}</pre>
        ) : (
          <div className="job-logs__empty">暂无日志</div>
        )}
      </div>
    </section>
  );
}
