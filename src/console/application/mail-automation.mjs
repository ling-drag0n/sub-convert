import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fetchMailboxOtpCandidates, filterMailboxOtpCandidatesByRequestTime } from "../../mail-otp.mjs";
import { normalizeMailRequestConfig, validMailUrl } from "../domain/mail-config.mjs";
import { appendJobLog } from "../domain/job-policy.mjs";
import { touchJob } from "../domain/job-state.mjs";
import { assertJobMailIntegration } from "../domain/integration-policy.mjs";

function safeMailError(error, headers = {}) {
  let message = String(error?.message || "读取收码接口失败");
  for (const rawValue of Object.values(headers)) {
    const value = String(rawValue || "");
    if (value) message = message.split(value).join("<已隐藏请求头>");
  }
  return message.replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>").slice(0, 180);
}

export function createMailAutomation({ submitCode, pollIntervalMs = 2_500, timeoutMs = 600_000, fetchForRequest = () => globalThis.fetch }) {
  let closed = false;
  const requests = new Map();
  const pending = new Set();

  function track(promise) {
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  }

  function contextFor(job) {
    const integration = job?.mailIntegration;
    assertJobMailIntegration(job);
    const source = integration?.source || "personal";
    const config = normalizeMailRequestConfig(integration?.config);
    const accountUrlMatchesConfigured = !validMailUrl(job.mailApiUrl)
      || job.mailApiUrl === config.url;
    // 固定 GET URL 也是真正的邮件集成。此前只有“账号 URL 恰好等于
    // 配置 URL”时才会被识别，导致统一 GET 配置完成 baseline 后，OTP
    // 阶段仍被判定为没有收件箱，直接退回人工输入。
    const configured = validMailUrl(config.url) && accountUrlMatchesConfigured && (
      config.method === "GET" || Boolean(job.mailRequestBody)
    );
    const personalAccountTarget = source === "personal"
      && config.method === "GET" && !config.url && validMailUrl(job.mailApiUrl);
    const useConfiguredRequest = configured || personalAccountTarget;
    return Object.freeze({
      source,
      method: configured ? config.method : "GET",
      url: configured ? config.url : validMailUrl(job.mailApiUrl) ? job.mailApiUrl : null,
      headers: useConfiguredRequest ? Object.freeze({ ...config.headers }) : Object.freeze({}),
      body: configured && config.method === "POST" ? job.mailRequestBody || "" : "",
      ...(useConfiguredRequest && config.detailUrl ? { detailUrl: config.detailUrl } : {}),
      ...(useConfiguredRequest && config.messagesPath ? { messagesPath: config.messagesPath } : {}),
      configured,
    });
  }

  function requestFor(context) {
    return {
      method: context.method,
      headers: context.headers,
      body: context.body,
      ...(context.detailUrl ? { detailUrl: context.detailUrl } : {}),
      ...(context.messagesPath ? { messagesPath: context.messagesPath } : {}),
    };
  }

  function stop(job) {
    requests.get(job)?.abort();
    requests.delete(job);
    job.mailPollToken = null;
    job.mailPollRunning = false;
    if (job.mailStatus === "polling") job.mailStatus = "stopped";
  }

  function baseline(job) {
    if (closed) return Promise.resolve();
    const context = contextFor(job);
    const controller = new AbortController();
    requests.get(job)?.abort();
    requests.set(job, controller);
    const baselinePrompt = "正在检查收件箱旧验证码";
    const shouldAnnounce = job.mailStatus !== "baseline" || job.prompt !== baselinePrompt;
    job.mailStatus = "baseline";
    job.mailApiError = null;
    job.prompt = baselinePrompt;
    touchJob(job);
    if (shouldAnnounce) appendJobLog(job, "[mail] 开始检查收件箱并记录旧验证码，完成后启动授权协议。\n");
    return track((async () => {
      try {
        const candidates = await fetchMailboxOtpCandidates(context.url, {
          request: requestFor(context), signal: controller.signal,
          fetchImpl: fetchForRequest(context),
        });
        if (controller.signal.aborted) return;
        candidates.forEach((candidate) => job.mailSeenCandidateKeys.add(candidate.key));
        job.mailStatus = "ready";
        job.mailApiError = null;
        appendJobLog(job, `[mail] 已记录收码接口中的 ${candidates.length} 个旧邮件验证码标识，等待新邮件。\n`);
      } catch (error) {
        if (controller.signal.aborted) return;
        job.mailStatus = "error";
        job.mailApiError = safeMailError(error, context.headers);
        job.prompt = "收件箱初始检查失败，正在继续启动授权协议";
        appendJobLog(job, `[mail] 首次读取收码接口失败：${job.mailApiError}\n`);
      } finally {
        if (requests.get(job) === controller) requests.delete(job);
      }
      touchJob(job);
    })());
  }

  function poll(job) {
    const context = contextFor(job);
    if (closed || !context.url || job.mailPollRunning || job.status !== "email_otp") return Promise.resolve();
    const controller = new AbortController();
    requests.set(job, controller);
    return track(runPoll(job, controller, context));
  }

  // 邮箱验证码阶段不能只看 job.mailApiUrl：统一邮件集成也可能提供
  // 固定 URL，而账号本身没有单独的取件地址。baseline 已经使用同一
  // contextFor 成功读取过邮箱时，这里必须把该配置视为可自动收码。
  function hasMailbox(job) {
    try {
      return Boolean(contextFor(job).url);
    } catch {
      return false;
    }
  }

  async function runPoll(job, controller, context) {
    const token = crypto.randomUUID();
    const startedAt = Date.now();
    const current = () => !controller.signal.aborted && job.mailPollToken === token
      && job.status === "email_otp" && job.child;
    job.mailPollToken = token;
    job.mailPollRunning = true;
    job.mailStatus = "polling";
    job.mailApiError = null;
    job.mailPollAttempts = 0;
    job.mailPollStartedAt = new Date(startedAt).toISOString();
    job.mailLastCheckedAt = null;
    touchJob(job);
    try {
      while (current() && Date.now() - startedAt < timeoutMs) {
        job.mailPollAttempts = (Number.isInteger(job.mailPollAttempts) ? job.mailPollAttempts : 0) + 1;
        job.mailLastCheckedAt = new Date().toISOString();
        touchJob(job);
        if (job.mailPollAttempts === 1 || job.mailPollAttempts % 3 === 0) {
          appendJobLog(job, `[mail] 第 ${job.mailPollAttempts} 次获取本次新邮箱验证码。\n`);
        }
        try {
          const candidates = filterMailboxOtpCandidatesByRequestTime(
            await fetchMailboxOtpCandidates(context.url, {
              request: requestFor(context), signal: controller.signal,
              fetchImpl: fetchForRequest(context),
            }), job.mailOtpRequestedAt,
          );
          if (!current()) return;
          const unseen = candidates.filter((candidate) => !job.mailSeenCandidateKeys.has(candidate.key));
          let fresh = unseen.find((candidate) => candidate.score >= 12);
          if (!fresh) {
            unseen.forEach((candidate) => {
              job.mailCandidateCounts.set(candidate.key, (job.mailCandidateCounts.get(candidate.key) || 0) + 1);
            });
            fresh = unseen.find((candidate) => (job.mailCandidateCounts.get(candidate.key) || 0) >= 2);
          }
          job.mailApiError = null;
          if (fresh) {
            appendJobLog(job, `[mail] 已找到本次新邮箱验证码，正在自动提交。\n`);
            await submitCode(job, fresh, token);
            return;
          }
          if (job.mailPollAttempts % 3 === 0) {
            appendJobLog(job, `[mail] 第 ${job.mailPollAttempts} 次未发现新验证码，${Math.max(1, Math.round(pollIntervalMs / 1000))} 秒后重试。\n`);
          }
        } catch (error) {
          if (!current()) return;
          job.mailStatus = "error";
          job.mailApiError = safeMailError(error, context.headers);
          touchJob(job);
          if (job.mailPollAttempts === 1 || job.mailPollAttempts % 3 === 0) {
            appendJobLog(job, `[mail] 第 ${job.mailPollAttempts} 次读取失败：${job.mailApiError}，将继续重试。\n`);
          }
        }
        await delay(pollIntervalMs, undefined, { signal: controller.signal });
      }
      if (current()) {
        job.mailStatus = "timeout";
        job.mailApiError = "自动收码等待超时，请手动输入或重新发送";
        job.prompt = "自动收码等待超时，请手动输入邮箱验证码";
        touchJob(job);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      if (job.mailPollToken === token) {
        job.mailPollRunning = false;
        job.mailPollToken = null;
        touchJob(job);
      }
      if (requests.get(job) === controller) requests.delete(job);
    }
  }

  async function close() {
    closed = true;
    for (const job of requests.keys()) stop(job);
    while (pending.size) await Promise.allSettled([...pending]);
  }

  return { baseline, poll, hasMailbox, stop, close };
}
