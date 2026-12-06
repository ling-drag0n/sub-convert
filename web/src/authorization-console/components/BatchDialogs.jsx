import React from "react";
import { CircleAlert, Filter, ListPlus, LoaderCircle, X } from "lucide-react";

export function BatchDialog({ text, busy, error, method, onChange, onClose, onSubmit }) {
  const count = countLines(text);
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <form className="batch-dialog" onSubmit={onSubmit} role="dialog" aria-modal="true" aria-labelledby="batch-title">
        <div className="dialog-header">
          <div><h2 id="batch-title">批量添加账号</h2><span>{count} 条，超出并发上限后自动排队</span></div>
          <button type="button" className="icon-button" onClick={onClose} disabled={busy} title="关闭"><X size={18} /></button>
        </div>
        <label className="batch-label" htmlFor="batch-input">{method === "POST" ? "每行：邮箱----编码请求体，或 邮箱----密码----编码请求体；邮箱及可识别字段顺序不限" : "每行一个账号：自动识别邮箱、密码、邮件 API 和 2FA，字段顺序不限"}</label>
        <textarea id="batch-input" value={text} onChange={(event) => onChange(event.target.value)} placeholder={method === "POST" ? "a@example.com----eyJtYWlsYm94X2lkIjoiaWQtYSJ9" : "name@icloud.com----https://mail.example/messages/name"} spellCheck="false" autoFocus />
        {error && <div className="dialog-error" role="alert"><CircleAlert size={15} />{error}</div>}
        <div className="dialog-footer">
          <button type="button" className="cancel-button" onClick={onClose} disabled={busy}>取消</button>
          <button type="submit" className="primary-button" disabled={!text.trim() || busy}>{busy ? <LoaderCircle className="spin" size={17} /> : <ListPlus size={17} />}创建 {count || ""} 条任务</button>
        </div>
      </form>
    </div>
  );
}

export function FilterDialog({ text, error, onChange, onClose, onSubmit }) {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <form className="batch-dialog filter-dialog" onSubmit={onSubmit} role="dialog" aria-modal="true" aria-labelledby="filter-title">
        <div className="dialog-header">
          <div><h2 id="filter-title">筛选账号</h2><span>{countLines(text)} 个邮箱</span></div>
          <button type="button" className="icon-button" onClick={onClose} title="关闭"><X size={18} /></button>
        </div>
        <label className="batch-label" htmlFor="filter-input">每行输入一个完整邮箱地址</label>
        <textarea id="filter-input" value={text} onChange={(event) => onChange(event.target.value)} placeholder={"name1@icloud.com\nname2@icloud.com"} spellCheck="false" autoFocus />
        {error && <div className="dialog-error" role="alert"><CircleAlert size={15} />{error}</div>}
        <div className="dialog-footer">
          <button type="button" className="cancel-button" onClick={onClose}>取消</button>
          <button type="submit" className="primary-button" disabled={!text.trim() || !countLines(text)}><Filter size={17} />应用筛选</button>
        </div>
      </form>
    </div>
  );
}

function countLines(value) {
  return String(value || "").split(/\r?\n/).filter((line) => line.trim()).length;
}
