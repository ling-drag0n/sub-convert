import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fetchMailboxOtpCandidates, filterMailboxOtpCandidatesByRequestTime } from "../../mail-otp.mjs";
import { normalizeMailRequestConfig, validMailUrl } from "../domain/mail-config.mjs";
import { appendJobLog, httpError } from "../domain/job-policy.mjs";
import { touchJob } from "../domain/job-state.mjs";

function safeMailError(error) {
  return String(error?.message || "读取收码接口失败")
    .replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>").slice(0, 180);
}

export function createMailAutomation({ submitCode, pollIntervalMs = 2_500, timeoutMs = 600_000, fetchForJob = () => globalThis.fetch }) {
  let config = { method: "GET", url: null, headers: {} };
  let closed = false;
  const requests = new Map();
  const pending = new Set();

  function track(promise) {
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  }

  function configure(value) {
    if (closed) throw httpError(503, "控制台正在关闭");
    config = normalizeMailRequestConfig(value);
    for (const job of requests.keys()) stop(job);
    return { method: config.method, urlConfigured: Boolean(config.url), headerCount: Object.keys(config.headers).length };
  }

  function requestFor(job) {
    if (!usesConfiguredTarget(job)) return { method: "GET", headers: {}, body: "" };
    return {
      method: config.method, headers: config.headers,
      body: config.method === "POST" ? job.mailRequestBody || "" : "",
    };
  }

  function urlFor(job) {
    return usesConfiguredTarget(job) ? config.url : job.mailApiUrl;
  }

  function usesConfiguredTarget(job) {
    return validMailUrl(config.url) && (config.method === "POST" && Boolean(job.mailRequestBody)
      || job.mailApiUrl === config.url);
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
    const controller = new AbortController();
    requests.get(job)?.abort();
    requests.set(job, controller);
    return track((async () => {
      try {
        const candidates = await fetchMailboxOtpCandidates(urlFor(job), {
          request: requestFor(job), signal: controller.signal, fetchImpl: fetchForJob(job, usesConfiguredTarget(job)),
        });
        if (controller.signal.aborted) return;
        candidates.forEach((candidate) => job.mailSeenCandidateKeys.add(candidate.key));
        job.mailStatus = "ready";
        job.mailApiError = null;
        appendJobLog(job, `[mail] 已记录收码接口中的 ${candidates.length} 个旧邮件验证码标识，等待新邮件。\n`);
      } catch (error) {
        if (controller.signal.aborted) return;
        job.mailStatus = "error";
        job.mailApiError = safeMailError(error);
        appendJobLog(job, `[mail] 首次读取收码接口失败：${job.mailApiError}\n`);
      } finally {
        if (requests.get(job) === controller) requests.delete(job);
      }
      touchJob(job);
    })());
  }

  function poll(job) {
    if (closed || !urlFor(job) || job.mailPollRunning || job.status !== "email_otp") return Promise.resolve();
    const controller = new AbortController();
    requests.set(job, controller);
    return track(runPoll(job, controller));
  }

  async function runPoll(job, controller) {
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
            await fetchMailboxOtpCandidates(urlFor(job), {
              request: requestFor(job), signal: controller.signal, fetchImpl: fetchForJob(job, usesConfiguredTarget(job)),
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
          job.mailApiError = safeMailError(error);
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

  return { configure, getConfig: () => config, baseline, poll, stop, close };
}
