import React, { useEffect, useRef, useState } from "react";
import {
  Ban,
  BadgePercent,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Copy,
  Download,
  FileText,
  KeyRound,
  LoaderCircle,
  LogIn,
  Mail,
  MailCheck,
  PhoneIncoming,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import { consoleFetch, consoleJson } from "../../api/console-client.mjs";
import { getInputConfig, extractResponseMessage, smsStatusText, TERMINAL_JOB_STATUSES } from "../model/jobs.mjs";
import { localTimestamp, saveDownloadResponse } from "../adapters/downloads.mjs";
import { formatDateTime } from "../model/formatting.mjs";
import { operationLabel } from "../model/jobs.mjs";
import { proxyOverride } from "../model/settings.mjs";
import { JobLogs } from "../../ui/JobLogs.jsx";
import { LoginConfigBadges, StatusBadge } from "./JobBadges.jsx";
import { PromotionResult } from "./PromotionResult.jsx";

export function JobRow({
  job,
  expanded,
  onToggleLogs,
  onError,
  selected,
  onToggleSelected,
  selectionSupported,
  smsProviderAvailable,
  smsProvider,
  onUpload,
  sub2apiUploadAvailable,
  totpSetupAvailable,
  passwordAddAvailable,
  forceReloginAvailable,
  retryAvailable,
  regenerateAvailable,
  accountProxyUrl,
  integrations,
  authorizationMode,
  onConvert,
  onCheckPromotion,
  promotionChecking,
  promotionsAvailable = true,
}) {
  const [value, setValue] = useState("");
  const [setupResult, setSetupResult] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [workspaceChoice, setWorkspaceChoice] = useState(job.workspaceId || "");
  const requestRef = useRef(null);
  const sequenceRef = useRef(0);

  useEffect(() => {
    setWorkspaceChoice(job.workspaceId || "");
  }, [job.id, job.workspaceId]);

  useEffect(() => {
    setValue("");
    requestRef.current?.controller.abort();
    requestRef.current = null;
    sequenceRef.current += 1;
    setSubmitting(false);
  }, [job.status]);

  useEffect(() => {
    const operation = job.lastOperationType;
    const shouldLoad = ["setup_2fa", "add_password"].includes(operation)
      && (job.status === "totp_setup_otp" || job.status === "completed" || job.status === "resume_available");
    if (!shouldLoad) {
      setSetupResult(null);
      return undefined;
    }
    const controller = new AbortController();
    consoleJson(`/api/jobs/${job.id}/account-setup-result`, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setSetupResult(data || null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSetupResult(null);
      });
    return () => controller.abort();
  }, [job.id, job.lastOperationType, job.operationId, job.status]);

  useEffect(() => () => {
    requestRef.current?.controller.abort();
    requestRef.current = null;
    sequenceRef.current += 1;
  }, []);

  function beginRequest() {
    requestRef.current?.controller.abort();
    const controller = new AbortController();
    const sequence = ++sequenceRef.current;
    requestRef.current = { controller, sequence };
    return { controller, sequence };
  }

  function isCurrent(controller, sequence) {
    return requestRef.current?.controller === controller
      && requestRef.current?.sequence === sequence
      && !controller.signal.aborted;
  }

  function authorizationOverride(mode = job.authorizationMode) {
    return mode ? { authorizationMode: mode } : {};
  }

  async function sendInput(action, submittedValue = value) {
    const { controller, sequence } = beginRequest();
    setSubmitting(true);
    try {
      await consoleJson(`/api/jobs/${job.id}/input`, {
        method: "POST",
        body: JSON.stringify({ action, value: submittedValue }),
        signal: controller.signal,
      });
      if (!isCurrent(controller, sequence)) return;
      setValue("");
      onError("");
    } catch (error) {
      if (isCurrent(controller, sequence)) onError(error.message);
    } finally {
      if (isCurrent(controller, sequence)) {
        requestRef.current = null;
        setSubmitting(false);
      }
    }
  }

  async function request(path, options = {}) {
    const { controller, sequence } = beginRequest();
    setSubmitting(true);
    try {
      await consoleJson(`/api/jobs/${job.id}/${path}`, {
        method: "POST",
        ...options,
        signal: controller.signal,
      });
      if (!isCurrent(controller, sequence)) return;
      onError("");
    } catch (error) {
      if (isCurrent(controller, sequence)) onError(error.message);
    } finally {
      if (isCurrent(controller, sequence)) {
        requestRef.current = null;
        setSubmitting(false);
      }
    }
  }

  async function cancel() {
    await request("cancel");
  }

  async function retry() {
    await request("retry", { body: JSON.stringify({ integrations: { mail: integrations?.mail }, ...authorizationOverride(), ...proxyOverride(accountProxyUrl) }) });
  }

  async function regenerate() {
    await request("regenerate", { body: JSON.stringify({ integrations: { mail: integrations?.mail }, ...authorizationOverride(), ...proxyOverride(accountProxyUrl) }) });
  }

  async function forceRelogin() {
    await request("relogin", { body: JSON.stringify({ integrations: { mail: integrations?.mail }, ...authorizationOverride(authorizationMode), ...proxyOverride(accountProxyUrl) }) });
  }

  async function switchWorkspace() {
    if (!workspaceChoice || workspaceChoice === job.workspaceId || !job.canForceRelogin) return;
    await request("relogin", {
      body: JSON.stringify({
        workspaceId: workspaceChoice,
        integrations: { mail: integrations?.mail },
        ...authorizationOverride(authorizationMode),
        ...proxyOverride(accountProxyUrl),
      }),
    });
  }

  async function setupTotp() {
    await request("setup-2fa", { body: JSON.stringify({ integrations: { mail: integrations?.mail }, ...proxyOverride(accountProxyUrl) }) });
  }

  async function addPassword() {
    if (!globalThis.confirm("确定为该账号生成并添加随机强密码吗？成功后会自动更新账号原始信息。")) return;
    await request("add-password", { body: JSON.stringify({ integrations: { mail: integrations?.mail }, ...proxyOverride(accountProxyUrl) }) });
  }

  async function copyTotpSecret() {
    try {
      await navigator.clipboard.writeText(setupResult?.totpSecret || job.totpSetupSecret || "");
      onError("");
    } catch {
      onError("无法自动复制，请手动选择 2FA 密钥");
    }
  }

  async function requestSmsNumber() {
    if (!smsProvider.ready) return;
    await request("sms-number", {
      body: JSON.stringify({ integrations: { sms: integrations?.sms } }),
    });
  }

  async function download() {
    const { controller, sequence } = beginRequest();
    setSubmitting(true);
    try {
      const response = await consoleFetch(`/api/jobs/${job.id}/download`, { signal: controller.signal });
      if (!response.ok) throw new Error((await response.json()).error || "下载失败");
      if (!isCurrent(controller, sequence)) return;
      const suffix = (job.resultAuthorizationMode || job.authorizationMode) === "web"
        ? "chatgpt-web-session"
        : "sub2api-import-oauth";
      await saveDownloadResponse(response, `${job.email}-${suffix}-${localTimestamp()}.json`);
      if (isCurrent(controller, sequence)) onError("");
    } catch (error) {
      if (isCurrent(controller, sequence)) onError(error.message);
    } finally {
      if (isCurrent(controller, sequence)) {
        requestRef.current = null;
        setSubmitting(false);
      }
    }
  }

  // 有已保存取件地址时，邮箱码由后台轮询自动提交；只有自动收码超时
  // 后才显示手动输入，避免重授权刚进入邮箱页就误显示人工输入框。
  const autoEmailWaiting = job.status === "email_otp"
    && job.autoEmailOtp
    && job.mailStatus !== "timeout";
  const mailBaselineWaiting = job.autoEmailOtp
    && ["starting", "working"].includes(job.status)
    && ["baseline", "error"].includes(job.mailStatus);
  const inputConfig = autoEmailWaiting ? null : getInputConfig(job.status, job.currentPhone);
  const terminal = TERMINAL_JOB_STATUSES.includes(job.status);
  return (
    <tr className={`job-row status-${job.status}`}>
      <td className="select-cell">
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelected}
          disabled={!selectionSupported}
          aria-label={`选择 ${job.email}`}
        />
      </td>
      <td>
        <div className="account-cell">
          <div className="account-avatar">{job.email.slice(0, 1).toUpperCase()}</div>
          <div className="account-details">
            <strong>{job.email}</strong>
            {(job.promotion || (promotionsAvailable && job.canCheckPromotions)) && (
              <PromotionResult job={job} checking={promotionChecking} />
            )}
            <div className="job-account-meta">
              <LoginConfigBadges job={job} />
              <span className="job-account-ref" title={`任务 ${job.id.slice(0, 8)}`}>任务 {job.id.slice(0, 8)}</span>
            </div>
            {job.workspaces?.length > 1 && (
              <div className="job-workspace-picker">
                <label>
                  <span>授权空间</span>
                  <select
                    aria-label={`${job.email} 授权空间`}
                    value={workspaceChoice}
                    onChange={(event) => setWorkspaceChoice(event.target.value)}
                    disabled={submitting || !forceReloginAvailable || !job.canForceRelogin}
                  >
                    {job.workspaces.map((workspace) => (
                      <option key={workspace.id} value={workspace.id}>
                        {workspace.name || `${workspace.kind === "personal" ? "个人空间" : "团队空间"} · ${workspace.id}`}
                        {workspace.id === job.workspaceId ? "（当前）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="text-action"
                  onClick={() => void switchWorkspace()}
                  disabled={submitting || !forceReloginAvailable || !job.canForceRelogin || !workspaceChoice || workspaceChoice === job.workspaceId}
                >获取授权</button>
              </div>
            )}
          </div>
        </div>
      </td>
      <td><StatusBadge status={job.status} job={job} /></td>
      <td className="step-cell">
        <div className="prompt-line">{job.prompt}</div>
        {job.lastError && <div className="row-error">{extractResponseMessage(job.lastError)}</div>}
        {job.autoRepairBlocked && <div className="row-error">号池监控已永久跳过：{extractResponseMessage(job.autoRepairBlockedReason || "")}</div>}
        {job.totpSetupError && <div className="row-error">2FA：{extractResponseMessage(job.totpSetupError)}</div>}
        {job.passwordAddError && <div className="row-error">添加密码：{extractResponseMessage(job.passwordAddError)}</div>}
        {job.mailApiError && (job.status === "email_otp" || mailBaselineWaiting) && <div className="mail-error">{mailBaselineWaiting ? "收件箱初始检查失败：" : ""}{job.mailApiError}</div>}
        {mailBaselineWaiting && job.mailStatus === "baseline" && (
          <div className="mail-status"><MailCheck size={13} />收件箱：正在检查旧验证码，完成后启动授权协议</div>
        )}
        {mailBaselineWaiting && job.mailStatus === "error" && (
          <div className="mail-status"><CircleAlert size={13} />收件箱：初始检查失败，正在继续启动授权协议</div>
        )}
        {job.status === "email_otp" && job.autoEmailOtp && job.mailStatus === "polling" && (
          <div className="mail-status"><MailCheck size={13} />收码接口：正在自动获取本次新邮箱验证码</div>
        )}
        {job.currentPhone && ["working", "phone", "phone_otp"].includes(job.status) && (
          <div className="phone-target"><Smartphone size={13} />当前手机号：<strong>{job.currentPhone}</strong></div>
        )}
        {job.phoneError && <div className="phone-error"><CircleAlert size={13} />{job.phoneError}</div>}
        {job.smsStatus && !["idle", "unavailable"].includes(job.smsStatus) && (
          <div className={`sms-status ${job.smsStatus === "error" ? "error" : ""}`}>
            {job.smsStatus === "error" ? <CircleAlert size={13} /> : <PhoneIncoming size={13} />}
            <span>{smsStatusText(job)}</span>
          </div>
        )}
        {job.status === "totp_setup_otp" && (setupResult?.totpSecret || job.totpSetupSecret) && (
          <div className="totp-setup-secret">
            <span>2FA 密钥</span>
            <code>{setupResult?.totpSecret || job.totpSetupSecret}</code>
            <button type="button" className="icon-button" onClick={copyTotpSecret} title="复制 2FA 密钥"><Copy size={15} /></button>
          </div>
        )}
        {job.status === "totp_setup_otp" && setupResult?.otpauthUri && (
          <div className="totp-setup-secret">
            <span>验证器 URI</span>
            <code>{setupResult.otpauthUri}</code>
            <button type="button" className="icon-button" onClick={() => navigator.clipboard?.writeText(setupResult.otpauthUri)} title="复制验证器 URI"><Copy size={15} /></button>
          </div>
        )}
        {setupResult?.password && job.lastOperationType === "add_password" && (
          <div className="totp-setup-secret">
            <span>新密码</span>
            <code>{setupResult.password}</code>
            <button type="button" className="icon-button" onClick={() => navigator.clipboard?.writeText(setupResult.password)} title="复制新密码"><Copy size={15} /></button>
          </div>
        )}
        {inputConfig && (
          <div className="inline-entry">
            <div className="compact-input">
              {inputConfig.action === "password" ? <KeyRound size={15} /> : inputConfig.action.includes("otp") ? <ShieldCheck size={15} /> : <Smartphone size={15} />}
              <input
                value={value}
                onChange={(event) => setValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && value && !submitting) void sendInput(inputConfig.action);
                }}
                inputMode={inputConfig.inputMode}
                type={inputConfig.type || "text"}
                placeholder={inputConfig.placeholder}
                aria-label={inputConfig.placeholder}
                autoComplete={inputConfig.autoComplete || "one-time-code"}
              />
            </div>
            <button type="button" className="icon-button submit" onClick={() => void sendInput(inputConfig.action)} disabled={!value || submitting} title={inputConfig.submitLabel}>
              {submitting ? <LoaderCircle className="spin" size={17} /> : <Send size={17} />}
            </button>
            {job.status === "email_otp" && <button type="button" className="text-action" onClick={() => void sendInput("resend_email", "")} disabled={submitting}><RefreshCw size={14} />重发</button>}
            {job.status === "phone_otp" && (
              <>
                <button type="button" className="text-action" onClick={() => void sendInput("resend_phone", "")} disabled={submitting}><RefreshCw size={14} />重发</button>
                <button type="button" className="text-action" onClick={() => void sendInput("change_phone", "")} disabled={submitting}><RotateCcw size={14} />换号</button>
              </>
            )}
            {job.status === "phone" && smsProviderAvailable && (
              <>
                <span className="input-separator" aria-hidden="true" />
                <button type="button" className="platform-number-button" onClick={() => void requestSmsNumber()} disabled={!smsProvider.ready || submitting || job.smsStatus === "requesting"} title={smsProvider.ready ? `使用 ${smsProvider.name} 取号` : "请先完成接码平台配置"}>
                  {submitting || job.smsStatus === "requesting" ? <LoaderCircle className="spin" size={15} /> : <PhoneIncoming size={15} />}
                  {smsProvider.name || "平台"}取号
                </button>
              </>
            )}
          </div>
        )}
      </td>
      <td className="time-cell"><time dateTime={job.createdAt}>{formatDateTime(job.createdAt)}</time></td>
      <td className="operation-time-cell">
        <time dateTime={job.lastOperationAt || job.createdAt}>{formatDateTime(job.lastOperationAt || job.createdAt)}</time>
        <span>{operationLabel(job.lastOperationType)}</span>
      </td>
      <td>
        <div className="row-actions">
          {job.canDownload && <button type="button" className="download-button" onClick={() => void download()} disabled={submitting}><Download size={16} />下载</button>}
          {promotionsAvailable && job.canCheckPromotions && (
            <button
              type="button"
              className="promotion-button"
              onClick={() => onCheckPromotion?.(job)}
              disabled={submitting || promotionChecking}
              title="使用当前 Web Session 查询账号优惠和试用资格"
            >
              {promotionChecking ? <LoaderCircle className="spin" size={15} /> : <BadgePercent size={15} />}
              {promotionChecking ? "检测中" : "检测优惠/试用"}
            </button>
          )}
          {job.canDownload && (job.resultAuthorizationMode || job.authorizationMode) !== "web" && <button type="button" className="secondary-button" onClick={onConvert} title="将授权凭据送入格式转换"><FileText size={15} />转格式</button>}
          {sub2apiUploadAvailable && job.canDownload && (job.resultAuthorizationMode || job.authorizationMode) !== "web" && <button type="button" className="secondary-button" onClick={onUpload} disabled={submitting} title="上传到已配置的 Sub2API 号池"><Send size={16} />上传</button>}
          {regenerateAvailable && job.canRegenerate && authorizationMode !== "web" && job.authorizationMode !== "web" && job.resultAuthorizationMode !== "web" && <button type="button" className="regenerate-button" onClick={() => void regenerate()} disabled={submitting} title="重新授权：优先使用刷新令牌，失效后自动重新登录">{submitting ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}刷新授权</button>}
          {forceReloginAvailable && job.canForceRelogin && <button type="button" className="relogin-button" onClick={() => void forceRelogin()} disabled={submitting} title="跳过刷新令牌和旧检查点，完整重新登录后自动授权">{submitting ? <LoaderCircle className="spin" size={16} /> : <LogIn size={16} />}重新登录</button>}
          {totpSetupAvailable && job.canSetupTotp && <button type="button" className="icon-button" onClick={() => void setupTotp()} disabled={submitting} title="设置 2FA"><ShieldCheck size={16} /></button>}
          {passwordAddAvailable && job.canAddPassword && <button type="button" className="icon-button" onClick={() => void addPassword()} disabled={submitting} title="添加密码"><KeyRound size={16} /></button>}
          {retryAvailable && job.canRetry && <button type="button" className="retry-button" onClick={() => void retry()} disabled={submitting}>{submitting ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}{job.securityCheckRequired ? "手动重试" : job.canResume ? "继续流程" : "重新授权"}</button>}
          <button type="button" className="icon-button" onClick={onToggleLogs} title={expanded ? "收起日志" : "查看日志"}><FileText size={17} />{expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}</button>
          {!terminal && <button type="button" className="icon-button danger" onClick={() => void cancel()} disabled={submitting} title="取消任务"><Ban size={17} /></button>}
        </div>
      </td>
    </tr>
  );
}

export function JobRowWithLogs(props) {
  return (
    <>
      <JobRow {...props} />
      {props.expanded && <tr className="log-row"><td colSpan="7"><JobLogs jobId={props.job.id} active={!TERMINAL_JOB_STATUSES.includes(props.job.status)} /></td></tr>}
    </>
  );
}
