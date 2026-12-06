import React, { Suspense, lazy, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Database,
  ExternalLink,
  LoaderCircle,
  ShieldCheck,
  X,
} from "lucide-react";
import { loadCompletedCredentials } from "./api/console-client.mjs";
import "./console.css";
import "./reference-extension.css";

const AuthorizationConsole = lazy(() => import("./AuthorizationConsole.jsx"));
function AdvancedConsoleShell({
  onClose,
  onImport,
  onConvert,
}) {
  const [snapshot, setSnapshot] = useState({});
  const [importing, setImporting] = useState(false);

  const importCompleted = useCallback(async () => {
    if (importing) return;
    setImporting(true);
    try {
      await onImport();
    } finally {
      setImporting(false);
    }
  }, [importing, onImport]);

  return (
    <div className="studio-advanced-frame">
      <header className="studio-advanced-header">
        <div className="studio-advanced-title">
          <span className="studio-advanced-title-icon" aria-hidden="true">
            <ShieldCheck size={18} strokeWidth={1.8} />
          </span>
          <div>
            <h2 id="studio-advanced-title">高级授权与集成</h2>
            <p>管理本机授权任务、重登、验证码和 Sub2API 集成</p>
          </div>
        </div>
        <div className="studio-advanced-header-actions">
          <span className="studio-advanced-hint">
            <Database size={14} aria-hidden="true" />
            授权任务与凭据保存在本机
          </span>
          <button
            className="studio-advanced-import"
            type="button"
            onClick={importCompleted}
            disabled={importing}
          >
            {importing
              ? <LoaderCircle className="studio-advanced-spin" size={15} aria-hidden="true" />
              : <ExternalLink size={15} aria-hidden="true" />}
            导入本机授权结果
          </button>
          <button
            className="studio-advanced-close"
            type="button"
            onClick={onClose}
            aria-label="关闭高级授权与集成"
            title="关闭"
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="studio-advanced-body">
        <Suspense fallback={<p className="studio-advanced-status" role="status">正在载入授权工作台…</p>}>
          <AuthorizationConsole
            onSnapshot={setSnapshot}
            onConvert={onConvert}
          />
        </Suspense>
        {!snapshot.connected && (
          <p className="studio-advanced-status" role="status">
            本地授权服务正在连接；任务列表会自动刷新。
          </p>
        )}
      </div>
    </div>
  );
}

export function mountAdvancedConsole({ workspace, documentRef = document }) {
  const dialog = documentRef.createElement("dialog");
  dialog.className = "studio-advanced-dialog";
  dialog.setAttribute("aria-labelledby", "studio-advanced-title");
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog();
  });
  documentRef.body.append(dialog);

  let root = null;
  let opener = null;
  let closeRequested = false;
  let disposed = false;
  let sessionController = null;
  let focusTimer = null;
  const view = documentRef.defaultView || globalThis;

  const closeDialog = () => {
    closeRequested = true;
    sessionController?.abort();
    sessionController = null;
    if (focusTimer !== null) {
      view.clearTimeout(focusTimer);
      focusTimer = null;
    }
    if (dialog.open) dialog.close();
    root?.unmount();
    root = null;
    opener?.focus();
    opener = null;
  };

  const importToConverter = async (ids) => {
    const session = sessionController;
    if (disposed || !session || session.signal.aborted) return null;
    try {
      const payload = await loadCompletedCredentials(ids, { signal: session.signal });
      if (disposed || session.signal.aborted || session !== sessionController) return null;
      const count = workspace.importCredentials(payload);
      closeDialog();
      workspace.notify(`已导入 ${count} 个本机授权账号`);
    } catch (error) {
      if (disposed || session.signal.aborted || session !== sessionController) return null;
      workspace.notify(
        error instanceof Error ? error.message : "导入本机授权结果失败",
        "danger",
      );
      return null;
    }
  };

  const openDialog = (trigger) => {
    if (disposed) return;
    opener = trigger || documentRef.activeElement;
    closeRequested = false;
    sessionController ||= new AbortController();
    if (!root) {
      const container = documentRef.createElement("div");
      dialog.replaceChildren(container);
      root = createRoot(container);
      root.render(
        <AdvancedConsoleShell
          onClose={closeDialog}
          onImport={() => importToConverter(undefined)}
          onConvert={(ids) => importToConverter(ids)}
        />,
      );
    }
    if (!dialog.open) dialog.showModal();
    if (focusTimer !== null) view.clearTimeout(focusTimer);
    focusTimer = view.setTimeout(() => {
      focusTimer = null;
      dialog.querySelector(".studio-advanced-close")?.focus();
    }, 0);
  };

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog();
  });
  dialog.addEventListener("close", () => {
    if (!closeRequested) {
      closeDialog();
    }
  });
  return {
    open: openDialog,
    dispose() {
      if (disposed) return;
      disposed = true;
      closeDialog();
      dialog.remove();
    },
  };
}

export default mountAdvancedConsole;
