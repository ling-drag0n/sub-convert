import crypto from "node:crypto";
import { moduleForMode } from "../../../shared/access-contract.mjs";

export function createJobQueue({
  jobs,
  getLimits,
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
  const active = () => [...jobs.values()].filter((job) => occupiesActiveSlot(job) || job.child);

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
    while (dirty && !closed && !shouldPause?.()) {
      dirty = false;
      const queuedJobs = [...jobs.values()]
        .filter((job) => job.status === "queued" && !job.deleted && !job.pendingCreation)
        .sort((left, right) => String(left.queuedAt || left.createdAt)
          .localeCompare(String(right.queuedAt || right.createdAt)));
      for (const job of queuedJobs) {
        if (closed || shouldPause?.()) return;
        if (active().length >= getLimits().protocol) break;
        const mode = job.queuedMode || "full";
        let principal;
        try { principal = await checkScope(job.scope, moduleForMode(mode)); }
        catch (error) {
          if (error.status === 503) throw error;
          job.status = "canceled";
          job.prompt = "工作区或模块权限已失效，任务已取消";
          job.queueRunId = null;
          await saveJobMetadata(job);
          continue;
        }
        if (closed || shouldPause?.() || job.status !== "queued" || job.deleted) continue;
        await job.metadataWritePromise;
        if (closed || shouldPause?.() || job.status !== "queued" || job.deleted) continue;
        const running = active();
        if (running.length >= getLimits().protocol) break;
        // 跳过达到工作区限额或邮箱正忙的条目，不阻塞其它 Key。
        if (running.some((item) => item.email.toLowerCase() === job.email.toLowerCase())
          || running.filter((item) => item.scope === job.scope).length + networkCount(job.scope) >= principal.maxConcurrency) continue;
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
        job.updatedAt = now();
        try {
          await saveJobMetadata(job);
          if (closed || shouldPause?.() || job.queueRunId !== queueRunId || job.deleted) continue;
          void Promise.resolve(prepareAndLaunchJob(job, mode, queueRunId)).catch(() => {});
        } catch (error) {
          job.status = "failed";
          job.prompt = "任务状态保存失败，未启动协议进程";
          job.lastError = error.message;
          job.queueRunId = null;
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
    void saveJobMetadata(job).catch(() => {});
    schedule();
  }

  return Object.freeze({
    schedule, enqueue,
    async close() { closed = true; await flight?.catch(() => {}); },
  });
}
