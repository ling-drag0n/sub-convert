import {
  appendJobLog, failJobState, isTerminalStatus, markAuthorizationAutomatic,
  markAuthorizationRequirement, sanitizeJob,
} from "../domain/job-policy.mjs";
import { touchJob, transitionStage } from "../domain/job-state.mjs";

function responseMessage(value) {
  const text = String(value || "").trim();
  const index = text.indexOf("{");
  if (index >= 0) {
    try {
      const payload = JSON.parse(text.slice(index));
      const message = payload?.error?.message || payload?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {}
  }
  const match = text.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/i);
  if (match) {
    try { return JSON.parse(`"${match[1]}"`).trim(); }
    catch { return match[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").trim(); }
  }
  return text;
}

function phoneError(message) {
  const text = String(message || "");
  if (/suspicious behavior/i.test(text)) return "该手机号触发了风控，请更换手机号或稍后重试";
  if (/too many|rate.?limit|HTTP 429/i.test(text)) return "短信发送过于频繁，请稍后重试或更换手机号";
  if (/already|used|unsupported|invalid phone/i.test(text)) return "该手机号不可用或已被使用，请更换手机号";
  return "短信验证码发送失败，请更换手机号后重试";
}

function phoneOtpError(message) {
  const text = String(message || "");
  if (/phone_recently_used|phone number was recently used/i.test(text)) return "该手机号近期已被使用，已停止重复提交，请更换手机号";
  if (/phone_number_in_use|phone number already in use/i.test(text)) return "该手机号已绑定其他账号，请更换手机号";
  if (/expired/i.test(text)) return "手机验证码已过期，请重新发送或更换手机号";
  if (/too many|rate.?limit|HTTP 429/i.test(text)) return "验证次数过多，已停止自动提交，请稍后更换手机号";
  return "手机验证码不正确，请重新输入；也可以重新发送或更换手机号";
}

export function createProtocolObserver({
  persistence, mail, sms, auxiliary, onProxyRisk, onRefreshInvalid, onSubmit, onTerminate,
}) {
  if (typeof onTerminate !== "function") {
    throw new TypeError("protocol observer requires onTerminate");
  }
  const stage = transitionStage;

  function fail(job, message) {
    if (!failJobState(job, message)) return;
    mail.stop(job);
    sms.release(job, "idle");
    void persistence.saveMetadata(job).catch(() => {});
  }

  function interrupt(job, { status = "failed", prompt, message, security = false, save = false }) {
    if (isTerminalStatus(job.status)) return;
    mail.stop(job);
    sms.release(job, "idle");
    Object.assign(job, { status, prompt, lastError: message, phoneError: null });
    if (security) job.securityCheckRequired = true;
    if (status === "reauth_required") job.restartRequired = true;
    void onTerminate(job);
    touchJob(job);
    if (save) void persistence.saveMetadata(job).catch(() => {});
  }

  function securityCheck(job, profile = false, environmentFailure = false) {
    if (job.runMode === "totp_setup" || job.runMode === "password_add") {
      job[job.runMode === "totp_setup" ? "totpSetupError" : "passwordAddError"] = environmentFailure
        ? "SENTINEL_ENVIRONMENT_FAILED: 动态 Sentinel security token 构造失败，当前浏览器指纹环境已失效"
        : job.runMode === "totp_setup"
          ? profile ? "账号资料校验未通过，2FA 尚未设置" : "本次登录需要浏览器安全校验，2FA 尚未设置"
          : profile ? "账号资料校验未通过，密码尚未添加" : "添加密码需要浏览器安全校验，请稍后重试或更换代理 IP";
      touchJob(job);
      return;
    }
    interrupt(job, {
      prompt: profile ? "账号资料创建需要安全校验" : "手机号绑定需要浏览器安全校验",
      message: environmentFailure
        ? "SENTINEL_ENVIRONMENT_FAILED: 动态 Sentinel security token 构造失败，当前浏览器指纹环境已失效"
        : profile
        ? "邮箱验证码已经通过，但账号资料创建仍被 Sentinel 安全校验拒绝；可以点击重新授权再次生成动态校验令牌"
        : "邮箱登录已经成功，但服务端拒绝了本次纯协议短信请求；可以手动重试，若仍被拒绝则需要稍后再试",
      security: true, save: profile,
    });
  }

  function consume(job, rawText) {
    const attemptScan = `${job.proxyAttemptParserTail || ""}${rawText}`;
    job.proxyAttemptParserTail = attemptScan.slice(-160);
    let notices = "";
    for (const match of attemptScan.matchAll(/\[proxy-session-attempt\]\s+([a-f0-9-]{36})/gi)) {
      const id = match[1].toLowerCase();
      if (job.proxySessionAttemptIds.has(id)) continue;
      job.proxySessionAttemptIds.add(id);
      job.proxyRiskRetryCount = Math.min(10, (job.proxyRiskRetryCount || 0) + 1);
      job.proxyConnectionFailureCount = 0;
      notices += `[proxy] 正在检测第 ${job.proxyRiskRetryCount}/10 个新代理会话。\n`;
      void persistence.saveMetadata(job).catch(() => {});
    }
    const text = `${notices}${sanitizeJob(job, rawText)}`
      .replace(/^\[proxy-session-attempt\][^\r\n]*(?:\r?\n)?/gim, "");
    job.logs = `${job.logs}${text}`.slice(-80_000);
    const scan = `${job.parserTail}${text}`;
    job.parserTail = scan.slice(-2_000);

    if (scan.includes("[3/5] Password login page reached.")) {
      markAuthorizationRequirement(job, "password");
      if (job.password) markAuthorizationAutomatic(job, "password");
    }
    if (scan.includes("[3/5] Email OTP page reached.")) markAuthorizationRequirement(job, "emailOtp");
    const mailMarkers = [...scan.matchAll(/\[email-otp-requested-at\]\s+(\S+)/g)];
    const requestedAt = Date.parse(mailMarkers.at(-1)?.[1] || "");
    if (Number.isFinite(requestedAt)) job.mailOtpRequestedAt = requestedAt;
    if (["[checkpoint] Saved verified email login state.",
      "[checkpoint] Updated verified login state after adding the password.",
      "[checkpoint] Updated verified login state after setting 2FA."].some((marker) => scan.includes(marker))) {
      job.loginCheckpointAvailable = true;
    }
    if (scan.includes("[proxy-risk-retry]")) {
      void onProxyRisk(job, { connectionFailure: scan.includes("PROXY_CONNECTION_RETRY") });
      return;
    }
    if (job.runMode === "refresh" && scan.includes("REFRESH_TOKEN_INVALID")) {
      void onRefreshInvalid(job);
      return;
    }
    if (job.runMode === "totp_setup" && scan.includes("[2fa-setup-ready]")
      && !job.totpResultLoading && !job.totpSetupSecret) {
      job.totpResultLoading = true;
      const runId = job.runId;
      stage(job, "working", "2FA 密钥已经生成，正在安全读取");
      void auxiliary.loadTotp(job).catch((error) => {
        if (job.runId !== runId) return;
        job.totpSetupError = `无法读取 2FA 密钥：${error.message}`;
        void onTerminate(job);
        touchJob(job);
      }).finally(() => { if (job.runId === runId) job.totpResultLoading = false; });
    }
    if (job.runMode === "totp_setup" && scan.includes("[2fa-already-enabled]")) {
      job.totpKnownEnabled = true;
      stage(job, "working", "账号已经启用 2FA，正在收尾");
    }
    if (job.runMode === "totp_setup" && scan.includes("[ok] 2FA setup activated")) stage(job, "working", "2FA 已激活，正在安全保存密钥");
    if (scan.includes("[profile-security-check-required]")
      && /Could not generate the Sentinel security token/i.test(scan)) {
      securityCheck(job, true, true);
      return;
    }
    if (scan.includes("[security-check-required]")
      || scan.includes("[profile-security-check-required]")) {
      void onProxyRisk(job, { connectionFailure: false });
      return;
    }
    if (scan.includes("ACCOUNT_PROFILE_REQUIRED")) {
      interrupt(job, {
        prompt: "账号注册资料未完成",
        message: "邮箱验证已经成功，但该邮箱还没有完成账号资料填写。请先在官方页面完成姓名和出生日期后再重新授权。",
        save: true,
      });
      return;
    }
    const errors = [...scan.matchAll(/^\[error\]\s*([^\r\n]+)/gim)];
    if (/Your sign-in session is no longer valid|["']code["']\s*:\s*["'](?:invalid_state|invalid_auth_step)["']|Invalid authorization step/i.test(errors.at(-1)?.[1] || "")) {
      if (job.runMode === "totp_setup" || job.runMode === "password_add") {
        job[job.runMode === "totp_setup" ? "totpSetupError" : "passwordAddError"] = job.runMode === "totp_setup"
          ? "设置 2FA 时登录状态失效，请稍后重试" : "添加密码时登录状态失效，请稍后重试";
        touchJob(job);
      } else {
        interrupt(job, { status: "reauth_required", prompt: "登录状态已失效，需要重新授权",
          message: "当前登录状态已经失效，继续更换手机号也无法发送验证码" });
      }
      return;
    }
    if (scan.includes("[auth-expired]")) {
      sms.release(job, "idle");
      job.currentPhone = null;
      job.phoneError = null;
      stage(job, "starting", "新登录状态被服务端拒绝，正在自动重新获取邮箱验证码");
    }
    if (scan.includes("Email OTP (r=resend, q=quit):")) {
      markAuthorizationRequirement(job, "emailOtp");
      stage(job, "email_otp", scan.includes("[email-otp-rejected]")
        ? "邮箱验证码错误，请重新输入或重新发送"
        : job.mailApiUrl ? "正在等待收码接口返回新验证码，也可以手动输入" : "请输入邮箱验证码");
      if (job.mailApiUrl) void mail.poll(job);
    }
    if (scan.includes("Password (q=quit):")) {
      markAuthorizationRequirement(job, "password");
      mail.stop(job);
      stage(job, "password", "请输入账号密码");
    }
    if (scan.includes("2FA setup OTP (6 digits, q=quit):")) stage(job, "totp_setup_otp", "请将密钥添加到验证器后输入当前 6 位验证码");
    const mfaReached = scan.lastIndexOf("[mfa] TOTP 2FA challenge reached.");
    const mfaPrompt = scan.lastIndexOf("2FA OTP (6 digits, q=quit):");
    if (mfaReached > mfaPrompt) {
      markAuthorizationRequirement(job, "mfa");
      stage(job, "working", job.totpSecret ? "正在自动完成 2FA 验证" : "正在准备 2FA 验证");
    } else if (mfaPrompt > mfaReached) {
      markAuthorizationRequirement(job, "mfa");
      stage(job, "mfa_otp", "请输入 6 位 2FA 验证码");
    }
    if (scan.includes("[mfa] Generated a 6-digit code from the configured 2FA key.")) markAuthorizationAutomatic(job, "mfa");
    const phonePrompt = scan.lastIndexOf("Phone number, E.164 format");
    const otpPrompt = scan.lastIndexOf("Phone OTP (r=resend, p=change phone, q=quit):");
    if (phonePrompt > otpPrompt) {
      mail.stop(job);
      stage(job, "phone", "请输入需要绑定的手机号");
    } else if (otpPrompt > phonePrompt) {
      if (job.smsStatus !== "error") job.phoneError = null;
      stage(job, "phone_otp", job.currentPhone ? `短信验证码已发送至 ${job.currentPhone}` : "请输入手机短信验证码");
      if (job.smsOrderId && job.smsNumber === job.currentPhone) void sms.poll(job);
    }
    const sendFailures = [...scan.matchAll(/\[warn\] Could not send SMS to (\+\d+):\s*([^\r\n]+)/g)];
    if (sendFailures.length) {
      const latest = sendFailures.at(-1);
      job.currentPhone = latest[1];
      job.phoneError = phoneError(latest[2]);
      if (job.smsOrderId && job.smsNumber === job.currentPhone) sms.release(job, "error", "该平台手机号无法接收验证码，请重新取号或手动输入其他手机号");
      stage(job, "phone", `手机号 ${job.currentPhone} 无法接收验证码，请更换手机号`);
    }
    const validation = [...scan.matchAll(/\[warn\] Phone OTP validation failed:\s*([^\r\n]+)/g)].at(-1)?.[1];
    if (validation) {
      job.phoneError = phoneOtpError(validation);
      sms.stop(job);
      if (job.smsStatus === "submitted") {
        job.smsStatus = "error";
        job.smsError = "平台返回的验证码未通过验证，请重新发送或更换手机号";
      }
      stage(job, "phone_otp", job.currentPhone ? `请重新输入发送至 ${job.currentPhone} 的验证码` : "请重新输入手机验证码");
      if (/phone_recently_used|phone number was recently used|phone_number_in_use|phone number already in use|too many|rate.?limit|HTTP 429/i.test(validation)) {
        job.smsError = job.phoneError;
        appendJobLog(job, "[sms] 当前手机号已被服务端拒绝，停止提交旧验证码并自动返回换号步骤。\n");
        void onSubmit(job, { action: "change_phone", value: "" }, { preservePhoneError: true })
          .catch((error) => fail(job, `无法自动返回换号步骤：${error.message}`));
        touchJob(job);
        return;
      }
    }
    if (scan.includes("[ok] Phone OTP validated")) sms.complete(job);
    if (scan.includes("[5/5] Select workspace") || scan.includes("[6/6] Convert OAuth callback")) stage(job, "finalizing", "正在完成授权并生成文件");
    if (scan.includes("[4/5] Existing workspace/session selected")) stage(job, "finalizing", "账号已绑定手机号，正在继续授权");
    if (scan.includes("[ok] Saved sub2api import:")) stage(job, "finalizing", "导入文件已生成，正在收尾");
    if (scan.includes("[ok] Account password added and saved securely")) stage(job, "finalizing", "密码已添加，正在安全保存新密码");
    if (errors.length) {
      const message = responseMessage(errors.at(-1)[1]);
      if (job.runMode === "totp_setup") job.totpSetupError = message;
      else if (job.runMode === "password_add") job.passwordAddError = message;
      else fail(job, message);
    }
    touchJob(job);
  }

  return { consume, fail };
}
