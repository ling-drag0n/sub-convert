export function parseReloginConcurrency(value) {
  const numeric = typeof value === "number"
    ? value
    : Number(String(value ?? "").trim());
  return Number.isSafeInteger(numeric) && numeric >= 1 ? numeric : null;
}

export function normalizeReloginConcurrency(value) {
  const parsed = parseReloginConcurrency(value);
  if (parsed !== null) return parsed;
  throw new TypeError("并发数必须是大于等于 1 的整数");
}

export function resolveConcurrencyLimit(access, operation) {
  const globalLimit = access.limits?.[operation === "relogin" ? "protocol" : "network"];
  const workspaceLimit = access.identity?.kind === "visitor"
    ? access.limits?.guestConcurrency
    : access.identity?.maxConcurrency;
  const limits = [globalLimit, workspaceLimit].map(parseReloginConcurrency).filter((value) => value !== null);
  return limits.length ? Math.min(...limits) : undefined;
}

const createAbortError = () => new DOMException("Aborted", "AbortError");

export function createChallengeExpiredError() {
  return Object.assign(new Error("验证会话已过期，请重新登录当前账号"), {
    code: "challenge_expired",
  });
}

// 不同邮箱可以并行；同一邮箱的操作始终串行，返回顺序与输入一致。
export async function runEmailQueue(items, runItem, {
  concurrency = 1,
  stopped = () => false,
} = {}) {
  const pending = items.map((item, index) => ({ item, index }));
  const running = new Set();
  const activeEmails = new Set();
  const results = new Array(items.length);
  const limit = normalizeReloginConcurrency(concurrency);
  const emailKey = (item) => String(item.email || item.uid).trim().toLowerCase();

  while (pending.length || running.size) {
    while (!stopped() && running.size < limit && pending.length) {
      const nextIndex = pending.findIndex(({ item }) => !activeEmails.has(emailKey(item)));
      if (nextIndex < 0) break;
      const { item, index } = pending.splice(nextIndex, 1)[0];
      const email = emailKey(item);
      activeEmails.add(email);
      const operation = Promise.resolve()
        .then(() => stopped() ? undefined : runItem(item, index))
        .then((value) => {
          results[index] = { status: "fulfilled", value };
        }, (reason) => {
          results[index] = { status: "rejected", reason };
        }).finally(() => {
          activeEmails.delete(email);
          running.delete(operation);
        });
      running.add(operation);
    }
    if (running.size) await Promise.race(running);
    else break;
  }
  return results;
}

// 多个并行任务共用一个人工验证窗口；等待项自行负责超时和取消。
export function createChallengeQueue() {
  const pending = [];
  let active;

  function advance() {
    if (active) return;
    const next = pending.shift();
    if (!next) return;
    if (next.signal?.aborted || Date.now() >= next.deadline) {
      next.reject(next.signal?.aborted ? createAbortError() : createChallengeExpiredError());
      next.cleanup();
      advance();
      return;
    }
    active = next;
    next.cleanup();
    let released = false;
    next.resolve(() => {
      if (released) return;
      released = true;
      if (active === next) active = undefined;
      advance();
    });
  }

  return {
    acquire({ signal, deadline }) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(createAbortError());
        if (!Number.isFinite(deadline) || deadline <= Date.now()) {
          return reject(createChallengeExpiredError());
        }
        let timer;
        const request = {
          resolve,
          reject,
          signal,
          deadline,
          cleanup() {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
          },
        };
        function remove(error) {
          const index = pending.indexOf(request);
          if (index < 0) return;
          pending.splice(index, 1);
          request.cleanup();
          reject(error);
          advance();
        }
        const abort = () => remove(createAbortError());
        signal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(
          () => remove(createChallengeExpiredError()),
          Math.min(2_147_483_647, deadline - Date.now()),
        );
        pending.push(request);
        advance();
      });
    },
  };
}
