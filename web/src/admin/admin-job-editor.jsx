import React, { useEffect, useRef, useState } from "react";
import { LoaderCircle, Save, X } from "lucide-react";
import { consoleJson } from "../api/console-client.mjs";
import { Feedback } from "../ui/Feedback.jsx";
import { ProxyPoolInput } from "../ui/ProxyPoolInput.jsx";
import { useRequestRegistry } from "../authorization-console/hooks/use-request-registry.mjs";

const FIELDS = [
  ["password", "登录密码", "password", "hasPassword"],
  ["totpSecret", "2FA 密钥", "password", "hasTotpKey"],
  ["mailApiUrl", "邮箱收码地址", "url", "autoEmailOtp"],
  ["mailRequestBody", "邮箱 POST 请求体", "textarea", "hasMailRequestBody"],
];
const emptyDraft = () => Object.fromEntries([...FIELDS.map(([field]) => field), "proxyUrl"].map((field) => [field, ""]));

export function AdminJobEditor({ job = null, proxyAvailable = false, onClose, onSaved }) {
  const dialog = useRef(null);
  const request = useRequestRegistry();
  const [draft, setDraft] = useState(emptyDraft);
  const [email, setEmail] = useState(job?.email || "");
  const [cleared, setCleared] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const editing = Boolean(job);
  const title = editing ? "编辑任务配置" : "新建授权任务";

  useEffect(() => {
    const trigger = globalThis.document.activeElement;
    const element = dialog.current;
    element.showModal();
    return () => {
      element.close();
      if (trigger?.isConnected) trigger.focus();
    };
  }, []);

  function change(field, value) {
    setDraft((current) => ({ ...current, [field]: value }));
  }
  function toggleClear(field, checked) {
    setCleared((current) => {
      const next = new Set(current);
      if (checked) next.add(field); else next.delete(field);
      return next;
    });
  }

  async function submit(event) {
    event.preventDefault();
    const controller = request.start("save");
    if (!controller) return;
    const patch = {};
    for (const [field, value] of Object.entries(draft)) {
      if (cleared.has(field)) patch[field] = null;
      else if (value !== "") patch[field] = value;
    }
    if (editing && !Object.keys(patch).length) {
      setError("请填写要替换的配置，或明确勾选要清除的字段");
      request.finish("save", controller);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const data = await consoleJson(editing ? `/api/jobs/${job.id}` : "/api/jobs", {
        method: editing ? "PATCH" : "POST",
        ensureSession: false,
        body: JSON.stringify(editing ? patch : { email: email.trim(), ...patch }),
        signal: controller.signal,
      });
      if (!request.isCurrent("save", controller)) return;
      onSaved(data, editing);
    } catch (saveError) {
      if (request.isCurrent("save", controller)) setError(saveError.message);
    } finally {
      if (request.isCurrent("save", controller)) setBusy(false);
      request.finish("save", controller);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="admin-modal admin-job-editor"
      aria-labelledby="admin-job-editor-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
    >
      <form onSubmit={submit}>
        <div className="admin-card-heading">
          <h2 id="admin-job-editor-title">{title}</h2>
          <button type="button" className="admin-close-button" aria-label="关闭任务编辑" disabled={busy} onClick={onClose}>
            <X size={17} aria-hidden="true" />
          </button>
        </div>
        <p className="admin-muted">
          {editing
            ? "留空保持原值，勾选清除才会移除。保存不启动授权，任务仍属于原工作区。"
            : "任务创建在管理员工作区，并使用现有授权队列。同邮箱已有任务会复用。"}
        </p>
        <Feedback message={error} onClose={() => setError("")} />
        <fieldset className="admin-form admin-job-fields" disabled={busy}>
          <label>
            <span>账号邮箱</span>
            <input type="email" required value={email} disabled={editing} autoFocus={!editing} onChange={(event) => setEmail(event.target.value)} />
          </label>
          {editing && <p className="admin-job-owner">工作区：<code>{job.scope}</code></p>}
          {FIELDS.map(([field, label, type, indicator], index) => (
            <div className="admin-job-field" key={field}>
              <label>
                <span>{label}{editing && job[indicator] ? " · 已配置" : ""}</span>
                {type === "textarea" ? (
                  <textarea value={draft[field]} disabled={cleared.has(field)} onChange={(event) => change(field, event.target.value)} rows={3} />
                ) : (
                  <input type={type} value={draft[field]} disabled={cleared.has(field)} onChange={(event) => change(field, event.target.value)} autoComplete="new-password" autoFocus={editing && index === 0} />
                )}
              </label>
              {editing && (
                <label className="admin-job-clear">
                  <input type="checkbox" checked={cleared.has(field)} onChange={(event) => toggleClear(field, event.target.checked)} />
                  <span>清除{label}</span>
                </label>
              )}
            </div>
          ))}
          <ProxyPoolInput
            value={draft.proxyUrl}
            onChange={(value) => change("proxyUrl", value)}
            configured={editing ? job.proxyConfigured : proxyAvailable}
            disabled={cleared.has("proxyUrl")}
            label="任务代理池"
            defaultOpen={!editing && !proxyAvailable}
            compact
          />
          <p className="admin-muted">
            {editing ? "替换代理会释放原检查点环境；清除后使用后台默认代理池。" : "留空使用后台默认代理池；没有可用代理时不创建授权任务。"}
          </p>
          {editing && (
            <label className="admin-job-clear">
              <input type="checkbox" checked={cleared.has("proxyUrl")} onChange={(event) => toggleClear("proxyUrl", event.target.checked)} />
              <span>清除任务代理池</span>
            </label>
          )}
        </fieldset>
        <div className="admin-modal-actions">
          <button type="button" className="admin-icon-button" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className="admin-button admin-button-primary" disabled={busy}>
            {busy ? <LoaderCircle size={15} className="admin-spin" aria-hidden="true" /> : <Save size={15} aria-hidden="true" />}
            {busy ? "正在保存" : editing ? "保存配置" : "创建任务"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
