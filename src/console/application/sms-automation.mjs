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

  function clientFor(providerId, config, {
    source = "personal", scope = "", requireMaxPrice = false,
  } = {}) {
    assertPrivateIntegrationSource(source, scope);
    return createSmsProvider(providerId, config, {
      ...providerOptions,
      ...(providerId === "smsbower" && requireMaxPrice ? { requireMaxPrice: true } : {}),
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

  function routeCandidates(client, providerId) {
    if (providerId !== "smsbower" || typeof client.getRoutes !== "function") return [null];
    const routes = client.getRoutes();
    if (!Array.isArray(routes) || !routes.length) return [null];
    return [...routes]
      .filter((route) => route && route.enabled !== false)
      .sort((left, right) => Number(left.priority || 0) - Number(right.priority || 0));
  }

  function shouldTryNextRoute(providerId, error) {
    if (providerId !== "smsbower") return false;
    if (error?.code && ["NO_NUMBERS", "WRONG_MAX_PRICE"].includes(String(error.code))) return true;
    return false;
  }

  function orderMetadata(order, route) {
    const country = order?.country || route?.country || null;
    const actualCost = order?.activationCost ?? order?.actualCost ?? null;
    const activationTime = order?.activationTime || null;
    const canGetAnotherSms = order?.canGetAnotherSms == null
      ? null
      : String(order.canGetAnotherSms) === "1" || order.canGetAnotherSms === true;
    return {
      smsRoute: route || null,
      smsCountry: country,
      smsActualCost: actualCost == null ? null : String(actualCost),
      smsActivationTime: activationTime,
      smsCanGetAnotherSms: canGetAnotherSms,
      smsActivationOperator: order?.activationOperator || null,
    };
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

  async function releaseRejectedOrder(job, client, requestId) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await track(client.release(requestId));
        return;
      } catch (error) {
        const message = safeSmsProviderError(error, client.apiKey);
        appendJobLog(job, `[sms] ${client.name} 号码释放失败：${message}，${attempt === 0 ? "正在重试" : "请在平台控制台检查订单"}。\n`);
      }
    }
    // 保留未释放订单，后续取号和关闭流程继续重试，取消成功前不再购买。
    Object.assign(job, {
      smsOrderId: String(requestId), smsNumber: null, smsClient: client, smsStatus: "error",
      smsError: "短信订单取消失败，请在平台控制台处理后重试",
    });
    touchJob(job);
    if (job.outputPath) await persistence.saveMetadata(job);
    throw httpError(502, job.smsError);
  }

  async function acquire(job, providerId, config, { source = "personal" } = {}) {
    requireStage(job, "phone");
    if (closed) throw httpError(503, "控制台正在关闭");
    if (job.smsStatus === "requesting") throw httpError(409, "正在获取手机号，请不要重复提交");
    let client;
    try {
      client = clientFor(providerId, config, { source, scope: job.scope, requireMaxPrice: true });
    } catch (error) {
      if (error.status) throw error;
      throw httpError(400, safeSmsProviderError(error, config?.apiKey));
    }
    await release(job);
    if (job.smsOrderId) throw httpError(502, "短信订单取消失败，请在平台控制台处理后重试");
    orders.add(job);
    Object.assign(job, {
      smsClient: client, smsProviderId: client.id, smsProviderName: client.name,
      smsServiceLabel: client.serviceLabel, smsStatus: "requesting", smsError: null,
    });
    touchJob(job);
    const controller = new AbortController();
    acquires.set(job, controller);
    let order;
    let selectedRoute = null;
    const releasedRequestIds = new Set();
    try {
      const routes = routeCandidates(client, providerId);
      let lastError;
      for (const route of routes) {
        let transientAttempt = 0;
        while (true) {
          try {
            if (typeof client.getNumberForRoute === "function" && route) {
              order = await track(client.getNumberForRoute(route, { signal: controller.signal }));
            } else {
              order = await track(client.getNumber({ signal: controller.signal }));
            }
            selectedRoute = route;
            break;
          } catch (error) {
            if (controller.signal.aborted) throw error;
            lastError = error;
            if (error?.requestId && typeof client.release === "function") {
              await releaseRejectedOrder(job, client, error.requestId);
              releasedRequestIds.add(String(error.requestId));
            }
            if (!shouldTryNextRoute(providerId, error)
              && error?.terminal === false && transientAttempt === 0) {
              transientAttempt += 1;
              await delay(error.retryAfterMs || 500, undefined, { signal: controller.signal });
              continue;
            }
            if (!shouldTryNextRoute(providerId, error) || route === routes.at(-1)) throw error;
            appendJobLog(job, `[sms] ${client.name} 当前国家无可用号码，切换到备用国家继续取号。\n`);
            break;
          }
        }
        if (order) break;
      }
      if (!order && lastError) throw lastError;
      if (controller.signal.aborted || closed || job.status !== "phone" || !job.child) {
        await releaseRejectedOrder(job, client, order.requestId);
        throw httpError(409, "任务已经不在手机号输入步骤，平台号码已释放");
      }
      Object.assign(job, {
        smsOrderId: order.requestId, smsNumber: order.number,
        smsStatus: "number_acquired", smsError: null,
        ...orderMetadata(order, selectedRoute),
      });
      await persistence.saveMetadata(job);
      appendJobLog(job, `[sms] 已从 ${client.name} 获取手机号并提交，等待短信发送结果。\n`);
      await submitInputLocked(job, { action: "phone", value: order.number }, { source: "sms-provider" });
    } catch (error) {
      if (controller.signal.aborted) return;
      const failedRequestId = order?.requestId || error?.requestId;
      if (failedRequestId && job.smsOrderId === failedRequestId) release(job, "error");
      else if (error?.requestId && !releasedRequestIds.has(String(error.requestId))) {
        // getNumber 已拿到 activation id 但号码格式校验失败时，仍要取消外部订单。
        await releaseRejectedOrder(job, client, error.requestId);
      }
      if (!order && !job.smsOrderId) {
        orders.delete(job);
        job.smsClient = null;
      }
      if (job.status === "phone") {
        job.smsStatus = "error";
        job.smsError = safeSmsProviderError(error, client.apiKey);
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

  // 请求当前订单的下一条短信。只有支持供应商级重发的适配器才执行
  // status=3；Luban/自定义接码没有该能力时保持原有协议重发行为。
  async function requestAnother(job) {
    const client = job.smsClient;
    const orderId = job.smsOrderId;
    if (!client || !orderId || typeof client.requestAnother !== "function") return false;
    if (job.smsCanGetAnotherSms === false) {
      return false;
    }
    try {
      await track(client.requestAnother(orderId));
      job.smsStatus = "waiting_sms";
      job.smsError = null;
      touchJob(job);
      return true;
    } catch (error) {
      job.smsStatus = "error";
      job.smsError = safeSmsProviderError(error, client.apiKey);
      touchJob(job);
      if (error.status) throw error;
      throw httpError(502, safeSmsProviderError(error, client.apiKey));
    }
  }

  function poll(job) {
    if (closed || !job.smsClient || !job.smsOrderId || job.smsPollToken
      || job.status !== "phone_otp" || !["number_acquired", "waiting_sms"].includes(job.smsStatus)) {
      return Promise.resolve();
    }
    const controller = new AbortController();
    polls.set(job, controller);
    const promise = runPoll(job, controller).catch((error) => {
      if (controller.signal.aborted) return;
      job.smsStatus = "error";
      job.smsError = safeSmsProviderError(error);
      appendJobLog(job, `[sms] 自动轮询异常：${job.smsError}\n`);
      touchJob(job);
    });
    return track(promise);
  }

  async function runPoll(job, controller) {
    const token = crypto.randomUUID();
    const orderId = job.smsOrderId;
    const client = job.smsClient;
    const startedAt = Date.now();
    const shouldMarkReady = job.smsStatus === "number_acquired";
    let nextPollDelayMs = pollIntervalMs;
    const current = () => !controller.signal.aborted && job.smsPollToken === token
      && job.smsOrderId === orderId && job.status === "phone_otp" && job.child;
    job.smsPollToken = token;
    job.smsStatus = "waiting_sms";
    job.smsError = null;
    touchJob(job);
    try {
      if (shouldMarkReady && client.markReady) {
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
              job.smsStatus = "submitting";
              job.smsError = null;
              appendJobLog(job, `[sms] 已从 ${client.name} 获取短信验证码并自动提交。\n`);
              await submitInputLocked(job, { action: "phone_otp", value: result.code }, { source: "sms-provider" });
              // 只有协议输入已成功写入，才记为最近提交验证码；否则瞬时
              // 提交失败时允许下一轮继续提交同一个有效验证码。
              job.smsLastSubmittedCode = result.code;
            });
            return;
          }
          job.smsStatus = "waiting_sms";
          job.smsError = null;
          nextPollDelayMs = pollIntervalMs;
        } catch (error) {
          if (controller.signal.aborted) return;
          if (!current()) return;
          job.smsStatus = error.terminal ? "error" : "waiting_sms";
          job.smsError = `${safeSmsProviderError(error)}，${error.terminal ? "可以手动输入验证码或更换手机号" : "正在自动重试"}`;
          nextPollDelayMs = error.retryAfterMs || pollIntervalMs;
          touchJob(job);
          if (error.terminal) return;
        }
        await delay(nextPollDelayMs, undefined, { signal: controller.signal });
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
    if (orderId && client && !job.smsNumber && job.smsStatus === "error") {
      return track(releaseRejectedOrder(job, client, orderId).then(() => {
        job.smsOrderId = null;
        return release(job, nextStatus, errorMessage);
      }).catch(() => {}));
    }
    orders.delete(job);
    Object.assign(job, {
      smsOrderId: null, smsNumber: null, smsClient: null, smsLastSubmittedCode: null,
      smsStatus: nextStatus, smsError: errorMessage,
    });
    if (nextStatus === "idle") {
      Object.assign(job, {
        smsProviderId: null, smsProviderName: null, smsServiceLabel: null,
        smsRoute: null, smsCountry: null, smsActualCost: null, smsActivationTime: null,
        smsCanGetAnotherSms: null, smsActivationOperator: null,
      });
    }
    let cleanupPromise = Promise.resolve();
    if (orderId && client) {
      cleanupPromise = track(client.release(orderId)).catch(() => {
        appendJobLog(job, `[sms] ${providerName} 号码释放请求失败，请在平台控制台检查订单。\n`);
      });
    }
    if (job.outputPath) void persistence.saveMetadata(job).catch(() => {});
    return cleanupPromise;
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

  return { acquire, options, poll, stop, requestAnother, release, complete, close };
}
