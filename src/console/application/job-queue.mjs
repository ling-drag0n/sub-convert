import crypto from "node:crypto";
import { moduleForMode } from "../../../shared/access-contract.mjs";
import { markJobProgress } from "../domain/job-state.mjs";

export function createJobQueue({
  jobs,
  getLimits,
  getProtocolCapacity = null,
  checkScope,
  networkCount = () => 0,
  isActive,
  occupiesActiveSlot,
  saveJobMetadata,
  prepareAndLaunchJob,
  shouldPause,
  now = () => new Date().toISOString(),
  createRunId = () => crypto.randomUUID(),
}) {
  if (!(jobs instanceof Map)) throw new TypeError("job queue requires a jobs map");
  if (typeof isActive !== "function") throw new TypeError("job queue requires isActive");
  if (typeof occupiesActiveSlot !== "function") throw new TypeError("job queue requires occupiesActiveSlot");
  if (typeof saveJobMetadata !== "function") throw new TypeError("job queue requires saveJobMetadata");
  if (typeof prepareAndLaunchJob !== "function") throw new TypeError("job queue requires prepareAndLaunchJob");

  let flight;
  let dirty = false;
  let closed = false;
  const readQueueSnapshot = () => {
    const state = {
      jobs: new Set(),
      emailCounts: new Map(),
      scopeCounts: new Map(),
      count: 0,
    };
    const queuedJobs = [];
    for (const job of jobs.values()) {
      if (occupiesActiveSlot(job) || job.child) addActive(state, job);
      if (job.status === "queued" && !job.deleted && !job.pendingCreation) queuedJobs.push(job);
    }
    return { state, queuedJobs };
  };

  function schedule() {
    if (closed || shouldPause?.()) return;
    dirty = true;
    if (flight) return flight;
    flight = run().finally(() => {
      flight = null;
      if (dirty && !closed && !shouldPause?.()) schedule();
    });
    // 调度失败不产生未处理拒绝；数据库失联由组合层统一停止准入。
    void flight.catch(() => {});
    return flight;
  }
  async function run() {
    // 一个调度轮次只建立一次全局活跃索引。后续只维护受本轮影响的条目，
    // 避免 queued 数量较大时对 jobs Map 做 O(n²) 重复扫描。
    let activeState;
    while (dirty && !closed && !shouldPause?.()) {
      dirty = false;
      const snapshot = readQueueSnapshot();
      activeState = snapshot.state;
      // 没有空闲槽位时无需排序等待队列；资源变化或任务结束会再次调度。
      if (activeState.count >= protocolLimit(activeState.count)) continue;
      const queuedJobs = snapshot.queuedJobs.sort((left, right) => String(left.queuedAt || left.createdAt)
        .localeCompare(String(right.queuedAt || right.createdAt)));
      for (const job of queuedJobs) {
        if (closed || shouldPause?.()) return;
        reconcileActive(activeState, occupiesActiveSlot);
        if (activeState.count >= protocolLimit(activeState.count)) break;
        const mode = job.queuedMode || "full";
        const candidate = captureQueueCandidate(job);
        let principal;
        await job.metadataWritePromise;
        if (closed || shouldPause?.() || !isQueueCandidate(job, candidate)) continue;
        try {
          principal = await checkScope(job.scope, moduleForMode(mode));
        } catch (error) {
          if (!isQueueCandidate(job, candidate)) continue;
          if (error.status === 503) throw error;
          job.status = "canceled";
          job.prompt = "工作区或模块权限已失效，任务已取消";
          job.queueRunId = null;
          await saveJobMetadata(job);
          continue;
        }
        if (closed || shouldPause?.() || !isQueueCandidate(job, candidate)) continue;
        reconcileActive(activeState, occupiesActiveSlot);
        if (activeState.count >= protocolLimit(activeState.count)) break;
        // 跳过达到工作区限额或邮箱正忙的条目，不阻塞其它 Key。
        const email = String(job.email || "").toLowerCase();
        if ((activeState.emailCounts.get(email) || 0) > 0
          || (activeState.scopeCounts.get(job.scope) || 0) + networkCount(job.scope) >= principal.maxConcurrency) continue;
        const queueRunId = createRunId();
        job.queueRunId = queueRunId;
        job.status = mode === "refresh"
          ? "refreshing"
          : mode === "totp_setup"
            ? "totp_starting"
            : mode === "password_add"
              ? "password_add_starting"
              : "starting";
        job.prompt = job.queuedStartPrompt || (mode === "refresh"
          ? "正在使用已有刷新令牌直接生成新授权"
          : mode === "totp_setup"
            ? "正在重新验证账号并准备设置 2FA"
            : mode === "password_add"
              ? "正在重新验证账号并准备添加密码"
              : "正在建立登录会话");
        job.queuedAt = null;
        markJobProgress(job, now());
        addActive(activeState, job);
        try {
          await saveJobMetadata(job);
          if (!isQueueReservation(job, queueRunId, candidate.operationId)) {
            removeActive(activeState, job);
            continue;
          }
        } catch (error) {
          if (!isQueueReservation(job, queueRunId, candidate.operationId)) {
            removeActive(activeState, job);
            continue;
          }
          removeActive(activeState, job);
          job.status = "failed";
          job.prompt = "任务状态保存失败，未启动协议进程";
          job.lastError = error.message;
          job.queueRunId = null;
          throw error;
        }
        try {
          principal = await checkScope(job.scope, moduleForMode(mode));
        } catch (error) {
          if (!isQueueReservation(job, queueRunId, candidate.operationId)) {
            removeActive(activeState, job);
            continue;
          }
          if (error.status === 503) {
            await rollbackReservation(job, activeState, candidate, queueRunId, saveJobMetadata, now);
            throw error;
          }
          removeActive(activeState, job);
          job.status = "canceled";
          job.queueRunId = null;
          job.prompt = "工作区或模块权限已失效，任务已取消";
          await saveJobMetadata(job);
          continue;
        }
        reconcileActive(activeState, occupiesActiveSlot);
        // 保存完成后再次检查资源、邮箱和最新工作区额度。此时只回滚当前
        // 尚未启动的预留，不触碰已经运行的其它任务。
        if (
          closed
          || shouldPause?.()
          || !isQueueReservation(job, queueRunId, candidate.operationId)
          || !canLaunchReserved(job, activeState, principal, protocolLimit(activeState.count), networkCount)
        ) {
          if (!closed && !shouldPause?.() && isQueueReservation(job, queueRunId, candidate.operationId)) {
            await rollbackReservation(job, activeState, candidate, queueRunId, saveJobMetadata, now);
          } else {
            removeActive(activeState, job);
          }
          continue;
        }
        // 让同步抛错也进入 Promise 链，同时保留同步异常的失败收尾。
        try {
          void Promise.resolve(prepareAndLaunchJob(job, mode, queueRunId)).catch(() => {});
        } catch (error) {
          removeActive(activeState, job);
          if (isQueueReservation(job, queueRunId, candidate.operationId)) {
            job.status = "failed";
            job.prompt = "协议进程启动失败";
            job.lastError = error.message;
            job.queueRunId = null;
          }
          throw error;
        }
      }
    }
  }

  function enqueue(job, mode, startPrompt) {
    job.queueRunId = null;
    job.status = "queued";
    job.prompt = "已加入任务队列";
    job.queuedMode = mode;
    job.queuedAt = now();
    job.queuedStartPrompt = startPrompt;
    job.updatedAt = now();
    const persisted = Promise.resolve().then(() => saveJobMetadata(job));
    persisted.catch(() => {});
    schedule();
    return persisted;
  }

  return Object.freeze({
    schedule, enqueue,
    async close() { closed = true; await flight?.catch(() => {}); },
  });

  function protocolLimit(activeCount) {
    const configured = Number(getLimits()?.protocol);
    const configuredLimit = Number.isFinite(configured) && configured >= 0
      ? Math.floor(configured)
      : 0;
    if (typeof getProtocolCapacity !== "function") return configuredLimit;
    try {
      const result = getProtocolCapacity({ configuredLimit, active: activeCount });
      if (result && typeof result.then === "function") {
        void Promise.resolve(result).catch(() => {});
        return 0;
      }
      const value = typeof result === "number"
        ? result
        : Number(result?.limit ?? (
          Number.isFinite(Number(result?.availableSlots))
            ? activeCount + Number(result.availableSlots)
            : NaN
        ));
      return Number.isFinite(value) && value >= 0
        ? Math.min(configuredLimit, Math.floor(value))
        : 0;
    } catch {
      // 资源采样失败时保守等待，避免在未知资源状态下放大并发。
      return 0;
    }
  }
}

function addActive(state, job) {
  if (state.jobs.has(job)) return;
  state.jobs.add(job);
  state.count += 1;
  const email = String(job.email || "").toLowerCase();
  state.emailCounts.set(email, (state.emailCounts.get(email) || 0) + 1);
  state.scopeCounts.set(job.scope, (state.scopeCounts.get(job.scope) || 0) + 1);
}

function removeActive(state, job) {
  if (!state.jobs.delete(job)) return;
  state.count -= 1;
  const email = String(job.email || "").toLowerCase();
  decrement(state.emailCounts, email);
  decrement(state.scopeCounts, job.scope);
}

function reconcileActive(state, occupiesActiveSlot) {
  for (const job of state.jobs) {
    if (!occupiesActiveSlot(job) && !job.child) removeActive(state, job);
  }
}

function captureQueueCandidate(job) {
  return {
    queueRunId: job.queueRunId ?? null,
    operationId: job.operationId,
    queuedAt: job.queuedAt ?? null,
    queuedMode: job.queuedMode ?? null,
  };
}

function isQueueCandidate(job, candidate) {
  return job.status === "queued"
    && !job.deleted
    && !job.pendingCreation
    && (job.queueRunId ?? null) === candidate.queueRunId
    && job.operationId === candidate.operationId
    && (job.queuedAt ?? null) === candidate.queuedAt
    && (job.queuedMode ?? null) === candidate.queuedMode;
}

function isQueueReservation(job, queueRunId, operationId) {
  return !job.deleted
    && !job.pendingCreation
    && job.queueRunId === queueRunId
    && job.operationId === operationId
    && job.status !== "queued"
    && !["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status);
}

function canLaunchReserved(job, state, principal, limit, networkCount) {
  if (state.count > limit) return false;
  const email = String(job.email || "").toLowerCase();
  if ((state.emailCounts.get(email) || 0) > 1) return false;
  const scopeCount = Math.max(0, (state.scopeCounts.get(job.scope) || 0) - 1);
  return scopeCount + networkCount(job.scope) < principal.maxConcurrency;
}

async function rollbackReservation(job, state, candidate, queueRunId, saveJobMetadata, now) {
  if (!isQueueReservation(job, queueRunId, candidate.operationId)) {
    removeActive(state, job);
    return false;
  }
  removeActive(state, job);
  job.status = "queued";
  job.queueRunId = candidate.queueRunId;
  job.queuedAt = candidate.queuedAt;
  job.prompt = "已加入任务队列";
  job.updatedAt = now();
  await saveJobMetadata(job).catch(() => {});
  return true;
}

function decrement(map, key) {
  const value = (map.get(key) || 0) - 1;
  if (value > 0) map.set(key, value);
  else map.delete(key);
}
