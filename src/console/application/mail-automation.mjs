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
    const configured = validMailUrl(config.url) && (
      (config.method === "POST" && Boolean(job.mailRequestBody))
      || job.mailApiUrl === config.url
    );
    const personalAccountTarget = source === "personal"
      && config.method === "GET" && !config.url && validMailUrl(job.mailApiUrl);
    const useConfiguredHeaders = configured || personalAccountTarget;
    return Object.freeze({
      source,
      method: configured ? config.method : "GET",
      url: configured ? config.url : validMailUrl(job.mailApiUrl) ? job.mailApiUrl : null,
      headers: useConfiguredHeaders ? Object.freeze({ ...config.headers }) : Object.freeze({}),
      body: configured && config.method === "POST" ? job.mailRequestBody || "" : "",
      configured,
    });
  }

  function requestFor(context) {
    return {
      method: context.method,
      headers: context.headers,
      body: context.body,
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

  async function runPoll(job, controller, context) {
    const token = crypto.randomUUID();
    const startedAt = Date.now();
    const current = () => !controller.signal.aborted && job.mailPollToken === token
      && job.status === "email_otp" && job.child;
    job.mailPollToken = token;
    job.mailPollRunning = true;
    job.mailStatus = "polling";
    job.mailApiError = null;
    touchJob(job);
    try {
      while (current() && Date.now() - startedAt < timeoutMs) {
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
            await submitCode(job, fresh, token);
            return;
          }
        } catch (error) {
          if (!current()) return;
          job.mailStatus = "error";
          job.mailApiError = safeMailError(error, context.headers);
          touchJob(job);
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

  return { baseline, poll, stop, close };
}
