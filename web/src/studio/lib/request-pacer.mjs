const requestAbortError = () => new DOMException("Aborted", "AbortError");

function abortableDelay(durationMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(requestAbortError());
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(requestAbortError());
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, durationMs);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function isLocalRateLimit(error) {
  const limit = error?.rateLimit;
  return error?.code === "local_rate_limited"
    && error?.httpStatus === 429
    && limit?.source === "site"
    && ["page", "ip"].includes(limit.scope)
    && limit.not_started === true
    && Number.isInteger(limit.retry_after_seconds)
    && limit.retry_after_seconds >= 1
    && limit.retry_after_seconds <= 60;
}

export function createRequestPacer({
  now = () => performance.now(),
  delay = abortableDelay,
} = {}) {
  let requestLimit = 10;
  let windowMs = 60_250;
  let blockedUntil = 0;
  let blockedScope = "page";
  const starts = [];
  const waiting = [];

  function policy(limit, seconds) {
    if (Number.isInteger(limit) && limit >= 1 && limit <= 60
      && Number.isInteger(seconds) && seconds >= 1 && seconds <= 60) {
      requestLimit = limit;
      windowMs = seconds * 1_000 + 250;
    }
  }

  async function acquire({ signal, onWait, beforeStart, deadline }) {
    const ticket = {};
    waiting.push(ticket);
    try {
      for (;;) {
        if (signal?.aborted) throw requestAbortError();
        const time = now();
        if (time >= deadline) {
          throw Object.assign(new Error("本次等待名额超过时限，请稍后手动继续"), {
            code: "local_rate_wait_timeout",
          });
        }
        beforeStart?.();
        while (starts.length && starts[0] + windowMs <= time) starts.shift();
        const slotAt = starts.length >= requestLimit ? starts[0] + windowMs : time;
        const waitMs = Math.max(0, blockedUntil - time, slotAt - time);
        if (waiting[0] === ticket && waitMs === 0) {
          starts.push(time);
          waiting.shift();
          return;
        }
        onWait?.({
          seconds: Math.max(1, Math.ceil(waitMs / 1_000)),
          scope: blockedUntil > time ? blockedScope : "page",
          local: true,
        });
        await delay(Math.min(1_000, waitMs || 250, deadline - time), signal);
      }
    } finally {
      const index = waiting.indexOf(ticket);
      if (index >= 0) waiting.splice(index, 1);
    }
  }

  async function run(operation, { signal, onWait, onStart, beforeStart } = {}) {
    const deadline = now() + 600_000;
    let retries = 0;
    for (;;) {
      await acquire({ signal, onWait, beforeStart, deadline });
      if (signal?.aborted) throw requestAbortError();
      beforeStart?.();
      onStart?.();
      try {
        return await operation();
      } catch (error) {
        if (!isLocalRateLimit(error)) throw error;
        blockedUntil = Math.max(blockedUntil, now() + error.rateLimit.retry_after_seconds * 1_000 + 250);
        blockedScope = error.rateLimit.scope;
        retries += 1;
        if (retries > 3 || signal?.aborted) throw signal?.aborted ? requestAbortError() : error;
      }
    }
  }

  return { run, policy };
}
