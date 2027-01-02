import {
  appendJobLog, failJobState, isTerminalStatus, markAuthorizationAutomatic,
  markAuthorizationRequirement, sanitizeJob,
} from "../domain/job-policy.mjs";
import { touchJob, transitionStage } from "../domain/job-state.mjs";
import { verificationFailures } from "../../upstream-verification.mjs";

// readline 提示没有换行；已完整的固定标记也可立即消费，避免等待用户输入后才更新界面。
const RECORD_BOUNDARY = new RegExp([
  "Email OTP (r=resend, q=quit):",
  "Password (q=quit):",
  "2FA setup OTP (6 digits, q=quit):",
  "2FA OTP (6 digits, q=quit):",
  "Phone number, E.164 format (p=quit):",
  "Phone OTP (r=resend, p=change phone, q=quit):",
  "[3/5] Password login page reached.",
  "[login] Password-first: submitting configured password on the current authentication session.",
  "[3/5] Email OTP page reached.",
  "[checkpoint] Saved verified email login state.",
  "[checkpoint] Updated verified login state after adding the password.",
  "[checkpoint] Updated verified login state after setting 2FA.",
  "[2fa-setup-ready]",
  "[2fa-already-enabled]",
  "[ok] 2FA setup activated",
  "[auth-expired]",
  "[email-otp-rejected]",
  "[mfa] TOTP 2FA challenge reached.",
  "[mfa] Generated a 6-digit code from the configured 2FA key.",
  "[ok] Phone OTP validated",
  "[5/5] Select workspace",
  "[6/6] Convert OAuth callback",
  "[4/5] Existing workspace/session selected",
  "[ok] Saved sub2api import:",
  "[ok] Account password added and saved securely",
  "[error] SIWC_INTERACTION_REQUIRED",
].map((marker) => marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).concat("\\r?\\n").join("|"), "g");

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
  const parsers = new WeakMap();

  function parserFor(job) {
    let parser = parsers.get(job);
    // 提交输入或重启时现有命令会清空 parserTail，同时丢弃此前未完成的记录。
    if (!parser || job.parserTail !== parser.snapshot) {
      parser = { tails: new Map(), snapshot: "", emailRejected: false, phoneOtpRejected: false };
      parsers.set(job, parser);
    }
    return parser;
  }

  function saveTails(job, parser) {
    parser.snapshot = [...parser.tails.values()].join("\n").slice(-2_000);
    job.parserTail = parser.snapshot;
  }

  function fail(job, message) {
    if (!failJobState(job, message)) return;
    mail.stop(job);
    sms.release(job, "idle");
    void onTerminate(job);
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
        ? "账号身份验证已经通过，但账号资料创建仍被 Sentinel 安全校验拒绝；可以点击重新授权再次生成动态校验令牌"
        : "账号登录已经成功，但服务端拒绝了本次纯协议短信请求；可以手动重试，若仍被拒绝则需要稍后再试",
      security: true, save: profile,
    });
  }

  function consume(job, rawText, source = "stdout") {
    const text = sanitizeJob(job, rawText);
    job.logs = `${job.logs}${text}`.slice(-80_000);
    const parser = parserFor(job);
    const stream = source === "stderr" ? "stderr" : "stdout";
    const scan = `${parser.tails.get(stream) || ""}${text}`;
    const records = [];
    let offset = 0;
    for (const match of scan.matchAll(RECORD_BOUNDARY)) {
      const end = match.index + match[0].length;
      records.push(scan.slice(offset, end));
      offset = end;
    }
    parser.tails.delete(stream);
    if (offset < scan.length) parser.tails.set(stream, scan.slice(offset).slice(-2_000));
    saveTails(job, parser);
    // 只处理新记录，历史 MFA/手机号提示不再覆盖后到的邮箱输入状态。
    for (const record of records) {
      if (isTerminalStatus(job.status)) break;
      const content = record.trimStart();
      if (content && consumeRecord(job, content, parser) === false) break;
    }
    touchJob(job);
  }

  function flush(job) {
    const parser = parserFor(job);
    const pending = [...parser.tails.values()];
    parser.tails.clear();
    saveTails(job, parser);
    for (const record of pending) {
      if (isTerminalStatus(job.status)) break;
      const content = record.trimStart();
      if (content && consumeRecord(job, content, parser) === false) break;
    }
    touchJob(job);
  }

  function consumeRecord(job, scan, parser) {
    const stopped = /^\[verification-stopped:([a-z_]+)\]/m.exec(scan)?.[1];
    if (stopped && Object.hasOwn(verificationFailures, stopped)) {
      const failure = verificationFailures[stopped];
      if (job.runMode === "totp_setup" || job.runMode === "password_add") {
        job[job.runMode === "totp_setup" ? "totpSetupError" : "passwordAddError"] = failure.message;
        touchJob(job);
      } else if (!isTerminalStatus(job.status)) {
        if (stopped === "security_challenge_required") {
          job.verificationFailure = null;
          void onProxyRisk(job, { connectionFailure: false });
        } else {
          // 未完成安全校验仍需人工处理，不自动反复提交登录。
          job.verificationFailure = stopped;
          interrupt(job, { ...failure, save: true });
        }
      }
      return false;
    }

    if (scan.includes("[3/5] Password login page reached.")
      || scan.includes("[login] Password-first: submitting configured password on the current authentication session.")) {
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
      return false;
    }
    if (job.runMode === "refresh" && scan.includes("REFRESH_TOKEN_INVALID")) {
      void onRefreshInvalid(job);
      return false;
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
      return false;
    }
    if (scan.includes("[security-check-required]")
      || scan.includes("[profile-security-check-required]")) {
      void onProxyRisk(job, { connectionFailure: false });
      return false;
    }
    if (scan.includes("ACCOUNT_PROFILE_REQUIRED")) {
      interrupt(job, {
        prompt: "账号注册资料未完成",
        message: "账号身份验证已经成功，但该邮箱还没有完成账号资料填写。请先在官方页面完成姓名和出生日期后再重新授权。",
        save: true,
      });
      return false;
    }
    const errors = [...scan.matchAll(/^\[error\]\s*([^\r\n]+)/gim)];
    const siwcInteractionRequired = job.authorizationProfile === "siwc"
      && errors.some((match) => /^SIWC_INTERACTION_REQUIRED(?:\s|$)/.test(match[1].trim()));
    if (siwcInteractionRequired) {
      // 同意页/额外验证需要用户在浏览器完成；这不是代理风控，也不是
      // refresh 失效，禁止 onProxyRisk 触发自动换代理重登风暴。
      job.siwcStatus = "interaction_required";
      job.verificationFailure = "interaction_required";
      interrupt(job, {
        status: "failed",
        prompt: "SIWC 授权需要完成浏览器同意或额外验证",
        message: "SIWC 授权需要用户完成浏览器同意或额外验证",
        save: true,
      });
      return false;
    }
    if (/Your sign-in session is no longer valid|["']code["']\s*:\s*["'](?:invalid_state|invalid_auth_step)["']|Invalid authorization step/i.test(errors.at(-1)?.[1] || "")) {
      if (job.runMode === "totp_setup" || job.runMode === "password_add") {
        job[job.runMode === "totp_setup" ? "totpSetupError" : "passwordAddError"] = job.runMode === "totp_setup"
          ? "设置 2FA 时登录状态失效，请稍后重试" : "添加密码时登录状态失效，请稍后重试";
        touchJob(job);
      } else {
        interrupt(job, { status: "reauth_required", prompt: "登录状态已失效，需要重新授权",
          message: "当前登录状态已经失效，继续更换手机号也无法发送验证码" });
      }
      return false;
    }
    if (scan.includes("[auth-expired]")) {
      parser.emailRejected = false;
      parser.phoneOtpRejected = false;
      sms.release(job, "idle");
      job.currentPhone = null;
      job.phoneError = null;
      stage(job, "starting", "新登录状态被服务端拒绝，正在按已有账号资料重新登录");
    }
    if (scan.includes("[email-otp-rejected]")) parser.emailRejected = true;
    if (scan.includes("Email OTP (r=resend, q=quit):")) {
      parser.phoneOtpRejected = false;
      markAuthorizationRequirement(job, "emailOtp");
      job.emailOtpRejected = parser.emailRejected;
      const hasMailbox = typeof mail.hasMailbox === "function"
        ? mail.hasMailbox(job)
        : Boolean(job.mailApiUrl);
      stage(job, "email_otp", parser.emailRejected
        ? "邮箱验证码错误，请重新输入或重新发送"
        : hasMailbox ? "正在自动获取邮箱验证码" : "请输入邮箱验证码");
      parser.emailRejected = false;
      if (hasMailbox && !job.mailPollRunning) {
        appendJobLog(job, "[mail] 检测到已保存取件地址，开始自动获取本次新邮箱验证码。\n");
        void mail.poll(job);
      }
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
      parser.phoneOtpRejected = false;
      mail.stop(job);
      stage(job, "phone", job.phoneError
        ? job.currentPhone ? `手机号 ${job.currentPhone} 无法接收验证码，请更换手机号` : "手机号验证未通过，请更换手机号"
        : "请输入需要绑定的手机号");
    } else if (otpPrompt > phonePrompt) {
      if (!parser.phoneOtpRejected && job.smsStatus !== "error") job.phoneError = null;
      stage(job, "phone_otp", parser.phoneOtpRejected
        ? job.currentPhone ? `请重新输入发送至 ${job.currentPhone} 的验证码` : "请重新输入手机验证码"
        : job.currentPhone ? `短信验证码已发送至 ${job.currentPhone}` : "请输入手机短信验证码");
      parser.phoneOtpRejected = false;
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
      parser.phoneOtpRejected = true;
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
        return false;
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
  }

  return { consume, flush, fail };
}
