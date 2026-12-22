import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createSmsProvider } from "../../sms-providers.mjs";
import { appendJobLog, httpError, requireStage } from "../domain/job-policy.mjs";
import { touchJob } from "../domain/job-state.mjs";
import { createIntegrationFetch } from "../infrastructure/integration-fetch.mjs";
import { assertPrivateIntegrationSource } from "../domain/integration-policy.mjs";

export function safeSmsProviderError(error, apiKey = "") {
  let message = String(error?.message || "接码平台请求失败");
  if (apiKey) message = message.replaceAll(apiKey, "<已隐藏密钥>");
  return message.replace(/api_?key=[^&\s]+/gi, "apikey=<已隐藏>")
    .replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>").replace(/[\r\n]+/g, " ").slice(0, 220);
}

// 持有号码订单和轮询资源；验证码始终回到任务服务的邮箱锁内提交。
export function createSmsAutomation({
  persistence, submitInputLocked, withLock, providerOptions = {},
  personalFetchImpl = createIntegrationFetch(),
  pollIntervalMs = 3_000, timeoutMs = 600_000,
}) {
  const poolPositions = new Map();
  const polls = new Map();
  const acquires = new Map();
  const priceRequests = new Set();
  const orders = new Set();
  const pending = new Set();
  let closed = false;
  let closePromise = null;

  function track(promise) {
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  }

  function clientFor(providerId, config, { source = "personal", scope = "" } = {}) {
    assertPrivateIntegrationSource(source, scope);
    return createSmsProvider(providerId, config, {
      ...providerOptions,
      ...(source === "personal" && providerId === "custom" ? { fetchImpl: personalFetchImpl } : {}),
      acquireCustomSmsEntry(entries) {
        const namespace = source === "personal" ? scope : "default";
        const key = crypto.createHash("sha256").update(JSON.stringify([namespace, entries])).digest("base64url");
        const index = poolPositions.get(key) || 0;
        if (index >= entries.length) return null;
        poolPositions.set(key, index + 1);
        return entries[index];
      },
    });
  }

  async function options(providerId, config, signal, context) {
    if (closed) throw httpError(503, "控制台正在关闭");
    const controller = new AbortController();
    priceRequests.add(controller);
    try {
      const client = clientFor(providerId, config, context);
      if (!client.listNumberOptions) throw httpError(400, "该接码平台不支持价格查询");
      return {
        providerId: client.id,
        options: await track(client.listNumberOptions({
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        })),
      };
    } catch (error) {
      if (controller.signal.aborted) return { providerId: String(providerId || "").toLowerCase(), options: [] };
      if (error.status) throw error;
      throw httpError(502, safeSmsProviderError(error, config?.apiKey));
    } finally {
      priceRequests.delete(controller);
    }
  }

  async function acquire(job, providerId, config, { source = "personal" } = {}) {
    requireStage(job, "phone");
    if (closed) throw httpError(503, "控制台正在关闭");
    if (job.smsStatus === "requesting") throw httpError(409, "正在获取手机号，请不要重复提交");
    let client;
    try {
      client = clientFor(providerId, config, { source, scope: job.scope });
    } catch (error) {
      if (error.status) throw error;
      throw httpError(400, safeSmsProviderError(error, config?.apiKey));
    }
    release(job);
    orders.add(job);
    Object.assign(job, {
      smsClient: client, smsProviderId: client.id, smsProviderName: client.name,
      smsServiceLabel: client.serviceLabel, smsStatus: "requesting", smsError: null,
    });
    touchJob(job);
    const controller = new AbortController();
    acquires.set(job, controller);
    let order;
    try {
      order = await track(client.getNumber({ signal: controller.signal }));
      if (controller.signal.aborted || closed || job.status !== "phone" || !job.child) {
        await track(client.release(order.requestId)).catch(() => {});
        throw httpError(409, "任务已经不在手机号输入步骤，平台号码已释放");
      }
      Object.assign(job, {
        smsOrderId: order.requestId, smsNumber: order.number,
        smsStatus: "number_acquired", smsError: null,
      });
      await persistence.saveMetadata(job);
      appendJobLog(job, `[sms] 已从 ${client.name} 获取手机号并提交，等待短信发送结果。\n`);
      await submitInputLocked(job, { action: "phone", value: order.number }, { source: "sms-provider" });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (order?.requestId && job.smsOrderId === order.requestId) release(job, "error");
      if (job.status === "phone") {
        job.smsStatus = "error";
        job.smsError = safeSmsProviderError(error, client.apiKey);
        if (!order) job.smsClient = null;
        touchJob(job);
      }
      if (error.status) throw error;
      throw httpError(502, safeSmsProviderError(error, client.apiKey));
    } finally {
      if (acquires.get(job) === controller) acquires.delete(job);
    }
  }

  function stop(job) {
    acquires.get(job)?.abort();
    acquires.delete(job);
    polls.get(job)?.abort();
    polls.delete(job);
    job.smsPollToken = null;
  }

  function poll(job) {
    if (closed || !job.smsClient || !job.smsOrderId || job.smsPollToken
      || job.status !== "phone_otp" || !["number_acquired", "waiting_sms"].includes(job.smsStatus)) {
      return Promise.resolve();
    }
    const controller = new AbortController();
    polls.set(job, controller);
    return track(runPoll(job, controller));
  }

  async function runPoll(job, controller) {
    const token = crypto.randomUUID();
    const orderId = job.smsOrderId;
    const client = job.smsClient;
    const startedAt = Date.now();
    const current = () => !controller.signal.aborted && job.smsPollToken === token
      && job.smsOrderId === orderId && job.status === "phone_otp" && job.child;
    job.smsPollToken = token;
    job.smsStatus = "waiting_sms";
    job.smsError = null;
    touchJob(job);
    try {
      if (client.markReady) {
        await client.markReady(orderId, { signal: controller.signal }).catch((error) => {
          if (controller.signal.aborted) return;
          appendJobLog(job, `[sms] ${client.name} 更新号码就绪状态失败：${safeSmsProviderError(error)}\n`);
        });
      }
      while (current() && Date.now() - startedAt < timeoutMs) {
        try {
          const result = await client.getSms(orderId, { signal: controller.signal });
          if (!current()) return;
          if (result.status === "received") {
            if (job.smsLastSubmittedCode === result.code) {
              job.smsStatus = "error";
              job.smsError = "接码平台仍返回已提交过的验证码，已停止重复提交";
              appendJobLog(job, `[sms] ${client.name} 返回了已提交过的验证码，已停止本次自动轮询。\n`);
              touchJob(job);
              return;
            }
            await withLock(job.email, async () => {
              if (!current()) return;
              job.smsLastSubmittedCode = result.code;
              job.smsStatus = "submitting";
              job.smsError = null;
              appendJobLog(job, `[sms] 已从 ${client.name} 获取短信验证码并自动提交。\n`);
              await submitInputLocked(job, { action: "phone_otp", value: result.code }, { source: "sms-provider" });
            });
            return;
          }
          job.smsStatus = "waiting_sms";
          job.smsError = null;
        } catch (error) {
          if (controller.signal.aborted) return;
          if (!current()) return;
          job.smsStatus = error.terminal ? "error" : "waiting_sms";
          job.smsError = `${safeSmsProviderError(error)}，${error.terminal ? "可以手动输入验证码或更换手机号" : "正在自动重试"}`;
          touchJob(job);
          if (error.terminal) return;
        }
        await delay(pollIntervalMs, undefined, { signal: controller.signal });
      }
      if (current()) {
        job.smsStatus = "error";
        job.smsError = "等待平台短信超时，可以手动输入验证码或更换手机号";
        touchJob(job);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      if (job.smsPollToken === token) {
        job.smsPollToken = null;
        touchJob(job);
      }
      if (polls.get(job) === controller) polls.delete(job);
    }
  }

  function release(job, nextStatus = "idle", errorMessage = null) {
    const orderId = job.smsOrderId;
    const client = job.smsClient;
    const providerName = job.smsProviderName || client?.name || "接码平台";
    stop(job);
    orders.delete(job);
    Object.assign(job, {
      smsOrderId: null, smsNumber: null, smsClient: null, smsLastSubmittedCode: null,
      smsStatus: nextStatus, smsError: errorMessage,
    });
    if (nextStatus === "idle") {
      Object.assign(job, { smsProviderId: null, smsProviderName: null, smsServiceLabel: null });
    }
    if (orderId && client) {
      void track(client.release(orderId)).catch(() => {
        appendJobLog(job, `[sms] ${providerName} 号码释放请求失败，请在平台控制台检查订单。\n`);
      });
    }
    if (job.outputPath) void persistence.saveMetadata(job).catch(() => {});
  }

  function complete(job) {
    const orderId = job.smsOrderId;
    const client = job.smsClient;
    if (!orderId || !client) return;
    stop(job);
    orders.delete(job);
    Object.assign(job, {
      smsOrderId: null, smsClient: null, smsLastSubmittedCode: null,
      smsStatus: "completed", smsError: null,
    });
    appendJobLog(job, `[sms] 手机验证码已通过，正在完成 ${client.name} 订单。\n`);
    if (client.complete) {
      void track(client.complete(orderId)).catch((error) => {
        appendJobLog(job, `[sms] ${client.name} 完成订单失败：${safeSmsProviderError(error)}\n`);
        touchJob(job);
      });
    }
    touchJob(job);
    if (job.outputPath) void persistence.saveMetadata(job).catch(() => {});
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      for (const controller of priceRequests) controller.abort();
      for (const controller of acquires.values()) controller.abort();
      for (const controller of polls.values()) controller.abort();
      for (const job of new Set([...polls.keys(), ...orders, ...acquires.keys()])) release(job);
      while (pending.size) await Promise.allSettled([...pending]);
    })();
    return closePromise;
  }

  return { acquire, options, poll, stop, release, complete, close };
}
