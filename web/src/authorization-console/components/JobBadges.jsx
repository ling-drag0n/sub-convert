import React from "react";
import {
  Ban,
  Check,
  CircleAlert,
  KeyRound,
  LoaderCircle,
  Mail,
  MailCheck,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Smartphone,
} from "lucide-react";

export function StatusBadge({ status }) {
  const config = {
    queued: ["排队中", <LoaderCircle key="icon" size={14} />],
    starting: ["启动中", <LoaderCircle key="icon" className="spin" size={14} />],
    working: ["处理中", <LoaderCircle key="icon" className="spin" size={14} />],
    password: ["待密码", <KeyRound key="icon" size={14} />],
    mfa_otp: ["待 2FA", <ShieldCheck key="icon" size={14} />],
    totp_starting: ["准备 2FA", <LoaderCircle key="icon" className="spin" size={14} />],
    password_add_starting: ["准备密码", <LoaderCircle key="icon" className="spin" size={14} />],
    totp_setup_otp: ["激活 2FA", <ShieldCheck key="icon" size={14} />],
    email_otp: ["待邮箱码", <Mail key="icon" size={14} />],
    phone: ["待手机号", <Smartphone key="icon" size={14} />],
    phone_otp: ["待手机码", <Smartphone key="icon" size={14} />],
    finalizing: ["生成中", <LoaderCircle key="icon" className="spin" size={14} />],
    refreshing: ["刷新授权", <RefreshCw key="icon" className="spin" size={14} />],
    completed: ["已完成", <Check key="icon" size={14} />],
    failed: ["失败", <CircleAlert key="icon" size={14} />],
    canceled: ["已取消", <Ban key="icon" size={14} />],
    reauth_required: ["待重新授权", <RefreshCw key="icon" size={14} />],
    resume_available: ["可继续", <RotateCcw key="icon" size={14} />],
  }[status] || [status, null];
  return <span className={`status-badge ${status}`}>{config[1]}{config[0]}</span>;
}

export function LoginMethodBadge({ job }) {
  if (job.loginMode === "password") {
    const methods = ["密码", job.autoEmailOtp ? "自动收码" : "", job.hasTotpKey ? "2FA" : ""].filter(Boolean);
    return (
      <span className="mail-mode password-mode">
        {job.hasTotpKey ? <ShieldCheck size={12} /> : <KeyRound size={12} />}
        {methods.join(" + ")}
      </span>
    );
  }
  if (job.autoEmailOtp) {
    return (
      <span className={`mail-mode ${["error", "timeout"].includes(job.mailStatus) ? "error" : ""}`}>
        {job.hasTotpKey ? <ShieldCheck size={12} /> : <MailCheck size={12} />}
        {job.hasTotpKey ? "自动收码 + 2FA" : "自动收码"}
      </span>
    );
  }
  if (job.loginMode === "manual") {
    return <span className="mail-mode unknown-mode"><CircleAlert size={12} />旧任务资料未记录</span>;
  }
  if (!job.hasTotpKey) return null;
  return <span className="mail-mode"><ShieldCheck size={12} />邮箱码 + 2FA</span>;
}
