import React from "react";
import {
  Ban,
  Check,
  CircleAlert,
  KeyRound,
  LoaderCircle,
  Mail,
  Monitor,
  RefreshCw,
  RotateCcw,
  Shield,
  Smartphone,
} from "lucide-react";
import "../../ui/job-status.css";

export function StatusBadge({ status, job }) {
  const effectiveStatus = job?.mailStatus === "baseline"
    && ["starting", "working"].includes(status)
    ? "mail_baseline"
    : status;
  const config = {
    queued: ["排队中", <LoaderCircle key="icon" size={14} />],
    starting: ["启动中", <LoaderCircle key="icon" className="spin" size={14} />],
    working: ["处理中", <LoaderCircle key="icon" className="spin" size={14} />],
    mail_baseline: ["检查收件箱", <LoaderCircle key="icon" className="spin" size={14} />],
    password: ["待密码", <KeyRound key="icon" size={14} />],
    mfa_otp: ["待 2FA", <Shield key="icon" size={14} />],
    totp_starting: ["准备 2FA", <LoaderCircle key="icon" className="spin" size={14} />],
    password_add_starting: ["准备密码", <LoaderCircle key="icon" className="spin" size={14} />],
    totp_setup_otp: ["激活 2FA", <Shield key="icon" size={14} />],
    email_otp: ["待邮箱码", <Mail key="icon" size={14} />],
    phone: ["待手机号", <Smartphone key="icon" size={14} />],
    phone_otp: ["待手机码", <Smartphone key="icon" size={14} />],
    finalizing: ["生成中", <LoaderCircle key="icon" className="spin" size={14} />],
    refreshing: ["刷新授权", <RefreshCw key="icon" className="spin" size={14} />],
    canceling: ["取消中", <LoaderCircle key="icon" className="spin" size={14} />],
    completed: ["已完成", <Check key="icon" size={14} />],
    failed: ["失败", <CircleAlert key="icon" size={14} />],
    canceled: ["已取消", <Ban key="icon" size={14} />],
    reauth_required: ["待重新授权", <RefreshCw key="icon" size={14} />],
    resume_available: ["可继续", <RotateCcw key="icon" size={14} />],
  }[effectiveStatus] || [effectiveStatus, null];
  return <span className={`status-badge ${effectiveStatus}`}>{config[1]}{config[0]}</span>;
}

export function LoginConfigBadges({ job }) {
  const authorizationMode = job.resultAuthorizationMode || job.authorizationMode;
  const configured = [
    job.hasPassword && "密码",
    job.hasTotpKey && "2FA 密钥",
    job.autoEmailOtp && "自动收码",
  ].filter(Boolean);
  return (
    <>
      {authorizationMode === "web" && (
        <span className="job-config"><Monitor size={12} aria-hidden="true" />Web Session</span>
      )}
      {configured.length > 0 && (
        <span className="job-config" title="仅表示已配置的登录资料，不代表本次验证顺序或结果">
          已配置：{configured.join("、")}
        </span>
      )}
      {!configured.length && job.loginMode === "manual" && (
        <span className="job-config">旧任务资料未记录</span>
      )}
    </>
  );
}
