import React, { useEffect, useRef, useState } from "react";
import {
  KeyRound,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { MODULES } from "../../../shared/access-contract.mjs";
import { Feedback } from "../ui/Feedback.jsx";
import { defaultKeyExpiry, isoToLocal, localToIso } from "./admin-model.mjs";

function ModuleChecks({ value, onChange, disabled = false }) {
  const selected = value instanceof Set ? value : new Set(value || []);
  return (
    <div className="admin-checks" aria-label="模块权限">
      {MODULES.map((module) => (
        <label key={module.id}>
          <input
            type="checkbox"
            checked={selected.has(module.id)}
            disabled={disabled}
            onChange={(event) => {
              const next = new Set(selected);
              if (event.target.checked) next.add(module.id);
              else next.delete(module.id);
              onChange(next);
            }}
          />
          <span>{module.label}</span>
        </label>
      ))}
    </div>
  );
}

export function CreateKeyPanel({
  name = "",
  expiresAt = defaultKeyExpiry(),
  maxConcurrency = "2",
  modules = [],
  busy = false,
  onNameChange,
  onExpiresAtChange,
  onMaxConcurrencyChange,
  onModulesChange,
  onSubmit,
}) {
  return (
    <section className="admin-card admin-key-create">
      <div className="admin-card-heading">
        <div>
          <p className="admin-kicker">ISSUE ACCESS KEY</p>
          <h2>创建访问 Key</h2>
        </div>
        <KeyRound size={18} aria-hidden="true" />
      </div>
      <form className="admin-form admin-key-form" onSubmit={onSubmit}>
        <label>
          <span>名称</span>
          <input
            value={name}
            onChange={(event) => onNameChange?.(event.target.value)}
            placeholder="例如：运营组"
            autoComplete="off"
          />
        </label>
        <div className="admin-form-row">
          <label>
            <span>有效期</span>
            <input
              type="datetime-local"
              value={expiresAt}
              onChange={(event) => onExpiresAtChange?.(event.target.value)}
            />
          </label>
          <label>
            <span>最大并发</span>
            <input
              type="number"
              min="1"
              max="10000"
              value={maxConcurrency}
              required
              onChange={(event) => onMaxConcurrencyChange?.(event.target.value)}
            />
          </label>
        </div>
        <p className="admin-muted">默认 30 天；清空有效期可设为长期有效。</p>
        <ModuleChecks
          value={modules}
          disabled={busy}
          onChange={(next) => onModulesChange?.(next)}
        />
        <button className="admin-button admin-button-primary" type="submit" disabled={busy}>
          {busy && <LoaderCircle className="admin-spin" size={15} aria-hidden="true" />}
          生成一次性 Key
        </button>
      </form>
    </section>
  );
}

function KeyRow({ item, onChange, onEdit, onRotate, onRevoke, onDelete, onError }) {
  const [busy, setBusy] = useState(false);
  const run = async (action) => {
    setBusy(true);
    try {
      await action?.();
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const status = item.revoked
    ? "已撤销"
    : item.enabled === false
      ? "已停用"
      : item.expiresAt
        ? `到期 ${new Date(item.expiresAt).toLocaleDateString()}`
        : "长期有效";
  const disabled = busy || item.revoked;
  const confirmDelete = () => {
    if (!globalThis.confirm(`永久删除「${item.name}」并使该 Key 的登录会话失效？历史任务保留，删除后不可恢复。`)) {
      return;
    }
    void run(() => onDelete?.(item));
  };

  return (
    <div className="admin-key-row">
      <div className="admin-key-main">
        <strong>{item.name || "未命名 Key"}</strong>
        <span>{item.prefix || "KEY"} · {status}</span>
      </div>
      <div className="admin-key-meta">
        <span>{Number(item.maxConcurrency || 1)} 并发</span>
        <span>{Array.isArray(item.modules) ? item.modules.length : 0} 个模块</span>
      </div>
      <div className="admin-key-actions">
        <button
          type="button"
          className="admin-icon-button"
          disabled={disabled}
          onClick={() => void run(() => onEdit?.(item))}
        >
          <Pencil size={13} aria-hidden="true" />编辑
        </button>
        <button
          type="button"
          className="admin-icon-button"
          title={item.enabled === false ? "启用" : "停用"}
          disabled={disabled}
          onClick={() => void run(() => onChange?.(item, { enabled: item.enabled === false }))}
        >
          {item.enabled === false ? "启用" : "停用"}
        </button>
        <button
          type="button"
          className="admin-icon-button"
          disabled={disabled}
          onClick={() => void run(() => onRotate?.(item))}
        >
          <RefreshCw size={14} aria-hidden="true" />轮换
        </button>
        <button
          type="button"
          className="admin-icon-button admin-danger"
          disabled={disabled}
          onClick={() => void run(() => onRevoke?.(item))}
        >
          <Trash2 size={14} aria-hidden="true" />撤销
        </button>
        <button
          type="button"
          className="admin-icon-button admin-danger"
          disabled={busy}
          onClick={confirmDelete}
        >
          <Trash2 size={14} aria-hidden="true" />删除
        </button>
      </div>
    </div>
  );
}

export function KeyListPanel({
  keys = [],
  loading = false,
  onChange,
  onEdit,
  onRotate,
  onRevoke,
  onDelete,
  onError,
}) {
  return (
    <section className="admin-card admin-key-list-panel">
      <div className="admin-card-heading">
        <div>
          <p className="admin-kicker">KEY WORKSPACES</p>
          <h2>已分发 Key</h2>
        </div>
        <span className="admin-count">{keys.length}</span>
      </div>
      {loading ? (
        <div className="admin-inline-loading" role="status">
          <LoaderCircle className="admin-spin" size={15} aria-hidden="true" />正在读取
        </div>
      ) : keys.length ? (
        <div className="admin-key-list">
          {keys.map((item) => (
            <KeyRow
              key={item.id}
              item={item}
              onChange={onChange}
              onEdit={onEdit}
              onRotate={onRotate}
              onRevoke={onRevoke}
              onDelete={onDelete}
              onError={onError}
            />
          ))}
        </div>
      ) : (
        <div className="admin-empty">还没有访问 Key，创建后在这里管理。</div>
      )}
    </section>
  );
}

export function KeyEditor({ item, onClose, onSave }) {
  const dialog = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState(item?.name || "");
  const [expiresAt, setExpiresAt] = useState(isoToLocal(item?.expiresAt));
  const [maxConcurrency, setMaxConcurrency] = useState(String(item?.maxConcurrency || 2));
  const [modules, setModules] = useState(() => new Set(item?.modules || []));

  useEffect(() => {
    const element = dialog.current;
    if (!element) return undefined;
    if (!element.open) element.showModal();
    return () => {
      if (element.open) element.close();
    };
  }, []);

  const close = () => {
    if (!busy) onClose?.();
  };

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await onSave?.({
        name: name.trim(),
        expiresAt: localToIso(expiresAt),
        maxConcurrency: Number(maxConcurrency),
        modules: [...modules],
      });
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="admin-modal"
      aria-labelledby="edit-key-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <form onSubmit={submit}>
        <div className="admin-card-heading">
          <h2 id="edit-key-title">编辑访问 Key</h2>
          <button
            type="button"
            className="admin-close-button"
            disabled={busy}
            onClick={close}
            aria-label="关闭"
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>
        <Feedback message={error} onClose={() => setError("")} />
        <div className="admin-form">
          <label>
            <span>名称</span>
            <input value={name} onChange={(event) => setName(event.target.value)} required autoFocus />
          </label>
          <div className="admin-form-row">
            <label>
              <span>有效期</span>
              <input
                type="datetime-local"
                value={expiresAt}
                onChange={(event) => setExpiresAt(event.target.value)}
              />
            </label>
            <label>
              <span>最大并发</span>
              <input
                type="number"
                min="1"
                max="10000"
                value={maxConcurrency}
                onChange={(event) => setMaxConcurrency(event.target.value)}
                required
              />
            </label>
          </div>
          <ModuleChecks value={modules} disabled={busy} onChange={setModules} />
        </div>
        <div className="admin-modal-actions">
          <button type="button" className="admin-icon-button" disabled={busy} onClick={close}>
            取消
          </button>
          <button type="submit" className="admin-button admin-button-primary" disabled={busy}>
            {busy
              ? <LoaderCircle className="admin-spin" size={15} aria-hidden="true" />
              : <Save size={15} aria-hidden="true" />}
            保存
          </button>
        </div>
      </form>
    </dialog>
  );
}
