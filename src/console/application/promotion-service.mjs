import crypto from "node:crypto";
import {
  canCheckPromotions, promotionForJob, promotionResultKey,
} from "../../../shared/promotion-contract.mjs";
import { parseProxyPool, resolveAuthorizationProxyPool } from "../../../shared/proxy-pool.mjs";
import { parsePromotionDirectory } from "../domain/promotions.mjs";

const failedStatuses = new Set(["error", "expired", "unknown"]);
const error = (status, message, code = "promotion_check_failed") =>
  Object.assign(new Error(message), { status, code });

export function createPromotionService({
  tasks, outcomes, persistence, access, admission, client, fingerprints,
  now = () => new Date().toISOString(),
}) {
  const flights = new Map();
  let closed = false;
  let closePromise;

  async function savePromotion(job, promotion) {
    const previous = job.promotion;
    job.promotion = promotion;
    try { await persistence.saveMetadata(job); }
    catch (failure) {
      // 运行任务可能仍引用同一缓存对象；失败写入不能伪装成已发布或永久检测中。
      job.promotion = previous;
      throw failure;
    }
  }

  async function prepare(id, principal, signal) {
    access.require(principal, "promotion");
    let job = await tasks.get(id, principal);
    if (job.scope !== principal.scope) throw error(404, "任务不存在");
    return tasks.withLock(job.email, async () => {
      signal.throwIfAborted();
      job = await tasks.get(id, principal);
      if (job.scope !== principal.scope) throw error(404, "任务不存在");
      if (!job.resultSaved) throw error(409, "请先完成账号授权");
      if ((job.resultAuthorizationMode || job.authorizationMode) !== "web") {
        return { unsupported: { id: job.id, email: job.email, promotion: promotionForJob(job), job: tasks.present(job) } };
      }
      if (!canCheckPromotions(job)) throw error(409, "账号任务正在执行，请结束后再检测优惠");
      const bundle = await outcomes.readValidated(job);
      const credentials = bundle.credentials || bundle.data.credentials;
      const workspaceId = job.workspaceId || credentials.workspace_id || credentials.account_id || credentials.chatgpt_account_id;
      signal.throwIfAborted();
      const profile = await fingerprints.select();
      const [proxyUrl] = parseProxyPool(resolveAuthorizationProxyPool(
        job.proxyUrl, access.getSettings().integrations,
      ));
      signal.throwIfAborted();
      const previous = job.promotion?.status === "checking"
        ? job.promotion.previousResult : job.promotion;
      const resultKey = promotionResultKey(job);
      const checkId = crypto.randomUUID();
      const old = promotionForJob(job);
      await savePromotion(job, {
        ...old, status: "checking", checkId, resultKey, previousResult: previous, attemptedAt: now(),
        stale: Boolean(old.checkedAt), reason: "正在查询当前账号返回的优惠和试用",
      });
      return { id: job.id, email: job.email, resultKey, checkId, previous, bundle: bundle.data, workspaceId, proxyUrl, profile };
    });
  }

  async function commit(context, principal, promotion, signal) {
    return tasks.withLock(context.email, async () => {
      signal?.throwIfAborted();
      const current = await tasks.get(context.id, principal);
      if (current.scope !== principal.scope || promotionResultKey(current) !== context.resultKey
        || current.promotion?.checkId !== context.checkId) {
        throw error(409, "授权结果已更新，请重新检测优惠", "promotion_result_changed");
      }
      // 持久化成功就是提交点；随后断开连接不再把已保存事实报告为取消。
      await savePromotion(current, { ...promotion, resultKey: context.resultKey });
      return { id: current.id, email: current.email, promotion: promotionForJob(current), job: tasks.present(current) };
    });
  }

  async function restore(context, principal) {
    if (!context || context.unsupported) return;
    await tasks.withLock(context.email, async () => {
      let current;
      try { current = await tasks.get(context.id, principal); } catch { return; }
      if (promotionResultKey(current) !== context.resultKey
        || current.promotion?.checkId !== context.checkId) return;
      await savePromotion(current, context.previous);
    });
  }

  async function perform(id, principal, signal) {
    let context;
    try {
      context = await prepare(id, principal, signal);
      if (context.unsupported) return context.unsupported;
      let snapshot;
      try {
        const payload = await admission.run({
          principal, module: "promotion", signal,
          operation: (innerSignal) => client.check(context.bundle, {
            proxyUrl: context.proxyUrl, profile: context.profile, signal: innerSignal,
          }),
        });
        signal.throwIfAborted();
        const secrets = [
          context.bundle.credentials.access_token,
          ...(context.bundle.cookies || []).map((cookie) => cookie.value),
        ];
        snapshot = {
          ...parsePromotionDirectory(payload, { checkedAt: now(), secrets, workspaceId: context.workspaceId }),
          stale: false, attemptedAt: now(),
        };
      } catch (failure) {
        signal.throwIfAborted();
        if (failure.name === "AbortError") throw failure;
        const previous = promotionForJob({
          resultSaved: true, authorizationMode: "web",
          // 旧结果只作历史展示，当前错误状态不参与活动筛选。
          ...await tasks.get(context.id, principal),
          promotion: context.previous,
        });
        snapshot = {
          ...previous, status: failure.code === "promotion_auth_expired" ? "expired" : "error",
          reason: checkFailureReason(failure), attemptedAt: now(),
          stale: Boolean(previous.checkedAt),
        };
      }
      signal.throwIfAborted();
      await access.checkScope(principal.scope, "promotion");
      signal.throwIfAborted();
      return await commit(context, principal, snapshot, signal);
    } catch (failure) {
      await restore(context, principal).catch(() => {});
      throw failure;
    }
  }

  function check(id, principal, { signal } = {}) {
    if (closed) return Promise.reject(error(503, "优惠检测服务正在关闭"));
    const key = `${principal?.scope}:${String(id)}`;
    if (flights.has(key)) return Promise.reject(error(409, "该账号正在检测优惠"));
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const promise = perform(String(id), principal, combined).finally(() => flights.delete(key));
    flights.set(key, { controller, promise });
    return promise;
  }

  async function batch(ids, principal, { signal } = {}) {
    access.require(principal, "promotion");
    const selected = await tasks.forPrincipal(principal).resolveForUpload(ids);
    const results = new Array(selected.length);
    let index = 0;
    const workers = Math.min(3, Number(principal.maxConcurrency) || 1, selected.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (index < selected.length) {
        signal?.throwIfAborted();
        const offset = index++;
        const job = selected[offset];
        try { results[offset] = await check(job.id, principal, { signal }); }
        catch (failure) {
          signal?.throwIfAborted();
          results[offset] = {
            id: job.id, email: job.email,
            promotion: { status: "error", reason: publicFailure(failure), offers: [], checkedAt: null },
          };
        }
      }
    }));
    return {
      results,
      succeeded: results.filter(({ promotion }) => !failedStatuses.has(promotion.status) && promotion.status !== "unsupported").length,
      failed: results.filter(({ promotion }) => failedStatuses.has(promotion.status)).length,
      unsupported: results.filter(({ promotion }) => promotion.status === "unsupported").length,
    };
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const { controller } of flights.values()) controller.abort();
    closePromise = (async () => {
      try { await client.close(); }
      finally { await Promise.allSettled([...flights.values()].map(({ promise }) => promise)); }
    })();
    return closePromise;
  }
  async function recover() {
    // 正常关闭会恢复旧结果；进程异常退出则在监听端口前收口遗留的检测中投影。
    const recovered = new Set();
    for (;;) {
      const page = await persistence.query("*", 1, null, { promotionStatus: "checking" });
      if (!page.jobs.length) return;
      for (const item of page.jobs) {
        if (recovered.has(item.id)) {
          throw error(500, "优惠检测状态恢复失败，请检查任务存储", "promotion_recovery_failed");
        }
        recovered.add(item.id);
        await tasks.withLock(item.email, async () => {
          const job = await persistence.get(item.id, item.scope);
          if (!job || job.promotion?.status !== "checking") return;
          const pending = job.promotion;
          await savePromotion(job, pending.previousResult || {
            status: "unknown", reason: "上次优惠检测被中断，请重新检测",
            offers: [], checkedAt: null, resultKey: pending.resultKey,
          });
        });
      }
    }
  }
  return { check, batch, close, recover };
}

function checkFailureReason(failure) {
  if (failure.code === "promotion_auth_expired") return "Web 登录已失效，请重新获取 Web Session";
  if (failure.code === "promotion_security_challenge") return "官方要求安全验证，请在官方页面完成后重试";
  if (failure.code === "PROXY_REQUIRED") return "请先配置该账号的授权代理";
  if (failure.code === "promotion_rate_limited" || failure.status === 429) return "请求过于频繁或并发已满，请稍后重试";
  if (failure.code === "promotion_timeout") return "优惠查询超时，请稍后重试";
  if (failure.code === "promotion_invalid_response") return "官方优惠响应格式异常";
  if (failure.code === "promotion_redirect") return "优惠查询返回跳转，请重新检查 Web 登录状态";
  return "优惠检测失败，请检查代理和 Web 登录状态后重试";
}

function publicFailure(failure) {
  if (failure.status === 404) return "任务不存在";
  if (failure.status === 409) return "账号状态或授权结果已变化，请刷新后重试";
  if (failure.status === 403) return "当前工作区未开放优惠检测";
  return checkFailureReason(failure);
}
