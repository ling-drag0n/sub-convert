import crypto from "node:crypto";

import {
  appendJobLog,
  canAddPassword,
  canSetupTotp,
  httpError,
  normalizeProxyUrl,
} from "../domain/job-policy.mjs";
import { recordOperation, touchJob, transitionStage } from "../domain/job-state.mjs";
import { updateJobMailIntegration } from "./integration-settings.mjs";
import {
  fileExists,
  generateStrongPassword,
  readPrivateJson,
  removePrivateFile,
} from "../infrastructure/files.mjs";

export function createAuxiliaryJobs({
  persistence,
  input,
  mail,
  sms,
  enqueue,
  resetRun,
  now = () => new Date().toISOString(),
} = {}) {
  requireMethod(persistence, "saveCredentials");
  requireMethod(persistence, "saveMetadata");
  requireMethod(input, "normalizeTotpSecret");
  requireMethod(mail, "stop");
  requireMethod(sms, "release");
  if (typeof enqueue !== "function") throw new TypeError("auxiliary jobs requires enqueue");
  if (typeof resetRun !== "function") throw new TypeError("auxiliary jobs requires resetRun");

  async function startTotp(job, options = {}) {
    if (!canSetupTotp(job)) {
      throw httpError(409, "只能为已完成授权，或已保存邮箱登录检查点且尚未设置 2FA 的账号设置 2FA");
    }
    if (job.totpSecret || job.hasTotpCredential) {
      throw httpError(409, "该账号已经保存了 2FA 密钥，无需重复设置");
    }
    if (job.totpKnownEnabled) {
      throw httpError(409, "该账号已经启用 2FA，但本地没有它的原始密钥，无法重复创建");
    }

    const resumeAuthorization = !job.resultSaved;
    if (resumeAuthorization && !(await fileExists(job.checkpointPath))) {
      job.loginCheckpointAvailable = false;
      throw httpError(409, "邮箱登录检查点已丢失，请先重新登录");
    }
    await applyProxyUpdate(job, options);
    if (!resumeAuthorization) await updateJobMailIntegration(job, options.mailIntegration, { input, persistence });
    mail.stop(job);
    sms.release(job, "idle");
    await resetRun(job, { preserveEnvironment: resumeAuthorization });
    await removePrivateFile(job.totpResultPath);

    job.currentPhone = null;
    job.phoneError = null;
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    job.totpSetupError = null;
    job.totpSetupAttempt = (job.totpSetupAttempt || 0) + 1;
    job.totpSetupResumesAuthorization = resumeAuthorization;
    job.operationId = crypto.randomUUID();
    resetProxyState(job);
    recordOperation(job, "setup_2fa", now());
    appendJobLog(job, `\n[2fa] 开始第 ${job.totpSetupAttempt} 次 2FA 设置，原授权文件保持不变。\n`);
    enqueue(job, "totp_setup", "正在重新验证账号并准备设置 2FA");
  }

  async function startPassword(job, options = {}) {
    if (!canAddPassword(job)) {
      throw httpError(409, "只能为已完成授权，或已保存邮箱登录检查点且尚未保存密码的账号添加密码");
    }

    const resumeAuthorization = !job.resultSaved;
    if (resumeAuthorization && !(await fileExists(job.checkpointPath))) {
      job.loginCheckpointAvailable = false;
      throw httpError(409, "邮箱登录检查点已丢失，请先重新登录");
    }
    await applyProxyUpdate(job, options);
    if (!resumeAuthorization) await updateJobMailIntegration(job, options.mailIntegration, { input, persistence });
    mail.stop(job);
    sms.release(job, "idle");
    await resetRun(job, { preserveEnvironment: resumeAuthorization });
    await removePrivateFile(job.passwordAddResultPath);

    job.currentPhone = null;
    job.phoneError = null;
    job.pendingNewPassword = generateStrongPassword();
    job.passwordAddResumesAuthorization = resumeAuthorization;
    job.operationId = crypto.randomUUID();
    job.passwordAddError = null;
    resetProxyState(job);
    recordOperation(job, "add_password", now());
    appendJobLog(job, "\n[password-add] 开始为无密码账号添加密码，新密码不会写入协议日志。\n");
    enqueue(job, "password_add", "正在重新验证账号并准备添加密码");
  }

  async function loadTotp(job) {
    const operationId = job.operationId;
    const runId = job.runId;
    const data = await readPrivateJson(job.totpResultPath);
    if (job.deleted || job.operationId !== operationId || job.runId !== runId) {
      throw new DOMException("2FA 操作已被替换", "AbortError");
    }
    if (data?.version !== 1) throw new Error("2FA 设置结果文件格式不正确");
    if (String(data.email || "").toLowerCase() !== String(job.email || "").toLowerCase()) {
      throw new Error("2FA 设置结果的账号身份不一致");
    }
    if (data.operation_id !== job.operationId || data.scope !== job.scope) {
      throw new Error("2FA 设置结果的操作身份不一致");
    }
    if (data.already_enabled) {
      job.totpKnownEnabled = true;
      job.totpSetupSecret = null;
      job.totpSetupUri = null;
      return data;
    }
    const secret = input.normalizeTotpSecret(data.secret);
    const uri = String(data.otpauth_uri || "");
    if (!uri.startsWith("otpauth://totp/")) throw new Error("2FA 设置地址格式不正确");
    job.totpSetupSecret = secret;
    job.totpSetupUri = uri;
    if (data.activation_mode === "automatic") {
      if (job.status !== "totp_setup_otp") {
        transitionStage(job, "working", "2FA 密钥已生成，正在自动激活", now());
      }
    } else {
      transitionStage(job, "totp_setup_otp", "密钥已生成，请添加到验证器后输入当前 6 位验证码", now());
    }
    return data;
  }

  async function finishPassword(job, code, signal) {
    const runId = job.runId;
    const operationId = job.operationId;
    const pendingPassword = job.pendingNewPassword;
    const resumeAuthorization = job.passwordAddResumesAuthorization;
    let result = null;
    try {
      result = await readPrivateJson(job.passwordAddResultPath);
    } catch (error) {
      if (error?.code !== "ENOENT") job.passwordAddError = `添加密码结果无法读取：${error.message}`;
    }
    assertCurrentResult(job, runId, operationId);

    const validResult = result?.version === 1
      && String(result.email || "").toLowerCase() === String(job.email || "").toLowerCase()
      && result.operation_id === job.operationId
      && result.scope === job.scope
      && typeof result.password === "string"
      && result.password === job.pendingNewPassword;
    if (validResult) {
      job.password = result.password;
      job.hasPasswordCredential = true;
      job.loginMode = "password";
      job.passwordAddedAt = result.added_at || now();
      await persistence.saveCredentials(job.email, job, job.scope);
      assertCurrentResult(job, runId, operationId);
      job.accountSetupResult = { operationId: job.operationId, password: result.password };
      job.passwordAddError = null;
      job.prompt = job.passwordAddResumesAuthorization
        ? "密码添加成功，可以继续未完成的 Codex 授权"
        : "密码添加成功，账号原始信息已经更新";
      appendJobLog(job, "[password-add] 密码添加成功，新密码已加密保存，未写入协议日志。\n");
    } else {
      job.prompt = job.passwordAddResumesAuthorization
        ? "本次添加密码未完成，原登录检查点仍可继续"
        : "原授权文件仍可使用，本次添加密码未完成";
      job.passwordAddError ||= signal
        ? `添加密码进程被 ${signal} 终止`
        : `添加密码进程退出，代码 ${code ?? "未知"}`;
      await removePrivateFile(job.passwordAddResultPath);
    }

    job.status = job.passwordAddResumesAuthorization ? "resume_available" : "completed";
    job.lastError = job.passwordAddResumesAuthorization
      ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
      : null;
    job.runMode = null;
    job.runId = null;
    job.pendingNewPassword = null;
    job.passwordAddResumesAuthorization = false;
    releaseEnvironment(job);
    touchJob(job, now());
    try {
      await persistence.saveMetadata(job);
    } catch (error) {
      job.pendingNewPassword = pendingPassword;
      job.passwordAddResumesAuthorization = resumeAuthorization;
      throw error;
    }
    if (validResult) await removePrivateFile(job.passwordAddResultPath);
  }

  function restorePassword(job, message) {
    const resumeAuthorization = Boolean(job.passwordAddResumesAuthorization);
    job.status = resumeAuthorization ? "resume_available" : "completed";
    job.prompt = resumeAuthorization
      ? "本次添加密码未完成，原登录检查点仍可继续"
      : "原授权文件仍可使用，本次添加密码未完成";
    job.passwordAddError = message;
    job.lastError = resumeAuthorization ? "点击继续流程可恢复 Codex 授权" : null;
    job.runMode = null;
    job.runId = null;
    job.pendingNewPassword = null;
    job.passwordAddResumesAuthorization = false;
    releaseEnvironment(job);
    job.child = null;
    touchJob(job, now());
    void removePrivateFile(job.passwordAddResultPath).catch(() => {});
    void persistence.saveMetadata(job).catch(() => {});
  }

  async function finishTotp(job, code, signal) {
    const runId = job.runId;
    const operationId = job.operationId;
    const resumeAuthorization = Boolean(job.totpSetupResumesAuthorization);
    let result = null;
    try {
      result = await loadTotp(job);
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      if (error?.code !== "ENOENT" && !job.totpSetupError) job.totpSetupError = error.message;
    }
    assertCurrentResult(job, runId, operationId);

    const activationSucceeded = result?.activation_succeeded === true;
    let removeResult = false;
    if (code === 0 && result?.already_enabled) {
      job.totpKnownEnabled = true;
      job.prompt = "账号已经启用 2FA，但服务端不会返回原始密钥";
      job.totpSetupError = "如需自动登录，请重新导入这个账号原有的 2FA 密钥";
      removeResult = true;
    } else if ((code === 0 || activationSucceeded) && result?.secret) {
      const secret = input.normalizeTotpSecret(result.secret);
      job.totpSecret = secret;
      job.hasTotpCredential = true;
      job.totpKnownEnabled = true;
      await persistence.saveCredentials(job.email, job, job.scope);
      assertCurrentResult(job, runId, operationId);
      job.accountSetupResult = { operationId: job.operationId, totpSecret: secret };
      job.prompt = activationSucceeded && code !== 0
        ? "2FA 已激活并保存，但最终状态确认未完成"
        : resumeAuthorization
          ? "2FA 已设置并安全保存，可以继续未完成的 Codex 授权"
          : "2FA 已设置并安全保存，可以继续下载或重新授权";
      job.totpSetupError = activationSucceeded && code !== 0
        ? "激活接口已返回成功，但后续确认请求失败；密钥已保留"
        : null;
      appendJobLog(job, "[2fa] 2FA 设置成功，密钥已加密保存，未写入协议日志。\n");
      removeResult = true;
    } else {
      job.prompt = resumeAuthorization
        ? "本次 2FA 设置未完成，原登录检查点仍可继续"
        : "授权文件仍然可用，本次 2FA 设置未完成";
      job.totpSetupError ||= signal
        ? `2FA 设置进程被 ${signal} 终止`
        : `2FA 设置进程退出，代码 ${code ?? "未知"}`;
    }

    job.status = resumeAuthorization ? "resume_available" : "completed";
    job.lastError = resumeAuthorization
      ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
      : null;
    job.runMode = null;
    job.runId = null;
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    job.totpSetupResumesAuthorization = false;
    releaseEnvironment(job);
    touchJob(job, now());
    try {
      await persistence.saveMetadata(job);
    } catch (error) {
      job.totpSetupResumesAuthorization = resumeAuthorization;
      throw error;
    }
    if (removeResult || !result?.secret || result?.activation_succeeded === false) {
      await removePrivateFile(job.totpResultPath);
    }
  }

  function restoreTotp(job, message) {
    const resumeAuthorization = Boolean(job.totpSetupResumesAuthorization);
    job.status = resumeAuthorization ? "resume_available" : "completed";
    job.prompt = resumeAuthorization
      ? "本次 2FA 设置未完成，原登录检查点仍可继续"
      : "授权文件仍然可用，本次 2FA 设置未完成";
    job.totpSetupError = message;
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    job.totpSetupResumesAuthorization = false;
    job.lastError = resumeAuthorization ? "点击继续流程可恢复 Codex 授权" : null;
    job.runMode = null;
    job.child = null;
    releaseEnvironment(job);
    void removePrivateFile(job.totpResultPath).catch(() => {});
    touchJob(job, now());
    void persistence.saveMetadata(job).catch(() => {});
  }

  return Object.freeze({
    startTotp,
    startPassword,
    loadTotp,
    finishTotp,
    finishPassword,
    restoreTotp,
    restorePassword,
  });

  async function applyProxyUpdate(job, options) {
    if (!Object.hasOwn(options, "proxyUrl")) return;
    const proxyUrl = normalizeProxyUrl(options.proxyUrl);
    if (proxyUrl === job.proxyUrl) return;
    if (!job.resultSaved && job.loginCheckpointAvailable) {
      throw httpError(409, "继续登录检查点需要保持原代理；请先重新授权，再修改代理");
    }
    job.proxyUrl = proxyUrl;
    await persistence.saveCredentials(job.email, job, job.scope);
  }

  function resetProxyState(job) {
    job.proxyRiskRetryCount = 0;
    job.proxyConnectionFailureCount = 0;
    job.proxyRiskRestarting = false;
    job.lastError = null;
    job.parserTail = "";
  }
}

function requireMethod(value, method) {
  if (!value || typeof value[method] !== "function") {
    throw new TypeError(`auxiliary jobs requires ${method}`);
  }
}

function assertCurrentResult(job, runId, operationId) {
  if (job.deleted || job.runId !== runId || job.operationId !== operationId) {
    // 留下已生效的结果文件，由取消收尾或重启恢复保存，避免丢失账号凭据。
    throw new DOMException("账号设置收尾已被替换", "AbortError");
  }
}

function releaseEnvironment(job) {
  if (job.status === "resume_available") return;
  job.environmentAttemptId = null;
  job.environmentProfileId = null;
  job.environmentProxyTemplate = null;
}
