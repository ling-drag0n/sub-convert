import React from "react";
import { ShieldCheck } from "lucide-react";

export function AuthorizationHeader({ stats }) {
  return (
    <header className="topbar">
      <div className="brand-block">
        <div className="brand-mark"><ShieldCheck size={21} strokeWidth={2.2} /></div>
        <div><h2>账号授权工作台</h2><p>登录、重登与 OAuth 授权，在同一处完成</p></div>
      </div>
      <div className="summary" aria-label="任务统计">
        <span><i className="status-dot active" />进行中 <strong>{stats.active}</strong></span>
        <span><i className="status-dot queued" />排队中 <strong>{stats.queued || 0}</strong></span>
        <span><i className="status-dot complete" />已完成 <strong>{stats.completed}</strong></span>
      </div>
    </header>
  );
}
