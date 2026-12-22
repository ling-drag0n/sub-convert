import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createChallengeQueue,
  normalizeReloginConcurrency,
  parseReloginConcurrency,
  resolveConcurrencyLimit,
  runEmailQueue
} from "../web/src/studio/lib/concurrency.mjs";
import { createRequestPacer } from "../web/src/studio/lib/request-pacer.mjs";

test("邮箱队列限制并发、串行处理同一邮箱，并保留逐项结果顺序", async () => {
  const activeEmails = new Set();
  let active = 0;
  let maximum = 0;
  const results = await runEmailQueue([
    { email: "ALICE@example.test" },
    { email: "alice@example.test" },
    { email: "bob@example.test" },
  ], async (item, index) => {
    const email = item.email.toLowerCase();
    assert.equal(activeEmails.has(email), false, "同一邮箱发生了并行操作");
    activeEmails.add(email);
    maximum = Math.max(maximum, ++active);
    try {
      await delay(5);
      if (index === 1) throw new Error("fixture rejection");
      return index;
    } finally {
      active -= 1;
      activeEmails.delete(email);
    }
  }, { concurrency: 2 });
  assert.equal(maximum, 2);
  assert.deepEqual(results.map(({ status }) => status), ["fulfilled", "rejected", "fulfilled"]);
  assert.equal(results[0].value, 0);
  assert.equal(results[1].reason.message, "fixture rejection");
  assert.equal(results[2].value, 2);
});

test("并发数接受任意正整数，不再固定为 1 或 2", async () => {
  assert.equal(parseReloginConcurrency("3"), 3);
  assert.equal(parseReloginConcurrency(8), 8);
  assert.equal(parseReloginConcurrency("1.5"), null);
  assert.equal(parseReloginConcurrency("0"), null);
  assert.equal(parseReloginConcurrency(""), null);
  assert.throws(() => normalizeReloginConcurrency(""), /并发数/);
  assert.equal(parseReloginConcurrency(Number.MAX_SAFE_INTEGER + 1), null);

  let active = 0;
  let maximum = 0;
  const results = await runEmailQueue(
    Array.from({ length: 8 }, (_, index) => ({ email: `user-${index}@example.test` })),
    async item => {
      active += 1;
      maximum = Math.max(maximum, active);
      await delay(2);
      active -= 1;
      return item.email;
    },
    { concurrency: 8 }
  );
  assert.equal(maximum, 8);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 8);
  await assert.rejects(
    runEmailQueue([], async () => {}, { concurrency: 0 }),
    { name: "TypeError" }
  );
});

test("可输入并发上限取工作区与实际资源池的较小值，不另设 1/2 或 20 的前端上限", () => {
  const access = {
    identity: { kind: "key", maxConcurrency: 8 },
    limits: { protocol: 6, network: 12, guestConcurrency: 1 },
  };
  assert.equal(resolveConcurrencyLimit(access, "relogin"), 6);
  assert.equal(resolveConcurrencyLimit(access, "probe"), 8);
  assert.equal(resolveConcurrencyLimit({ ...access, identity: { kind: "visitor" } }, "relogin"), 1);
  assert.equal(resolveConcurrencyLimit({ identity: {}, limits: {} }, "relogin"), undefined);
});
test("停止邮箱队列后不再启动等待项", async () => {
  let stopped = false;
  const started = [];
  const results = await runEmailQueue([
    { email: "alice@example.test" }, { email: "bob@example.test" },
  ], async (item) => {
    started.push(item.email);
    stopped = true;
    return "done";
  }, { concurrency: 1, stopped: () => stopped });
  assert.deepEqual(started, ["alice@example.test"]);
  assert.equal(results[0].value, "done");
  assert.equal(1 in results, false);
});

test("验证窗口的等待项可取消、可过期，重复释放不会让多个任务同时获得窗口", async () => {
  const queue = createChallengeQueue();
  const deadline = () => Date.now() + 5_000;
  const releaseFirst = await queue.acquire({ deadline: deadline() });
  const controller = new AbortController();
  const canceled = assert.rejects(
    queue.acquire({ deadline: deadline(), signal: controller.signal }),
    { name: "AbortError" },
  );
  const expired = assert.rejects(
    queue.acquire({ deadline: Date.now() + 20 }),
    { code: "challenge_expired" },
  );
  let nextGranted = false;
  const next = queue.acquire({ deadline: deadline() }).then((release) => {
    nextGranted = true;
    return release;
  });
  controller.abort();
  await canceled;
  await expired;
  assert.equal(nextGranted, false);
  releaseFirst();
  releaseFirst();
  const releaseNext = await next;
  let lastGranted = false;
  const last = queue.acquire({ deadline: deadline() }).then((release) => {
    lastGranted = true;
    return release;
  });
  await Promise.resolve();
  assert.equal(lastGranted, false);
  releaseNext();
  (await last)();
});

test("请求节流遵守滑动窗口，被取消的等待项不占后续名额", async () => {
  let time = 0;
  const pacer = createRequestPacer({
    now: () => time,
    delay: async (duration, signal) => {
      signal?.throwIfAborted();
      time += duration;
    },
  });
  pacer.policy(1, 1);
  const starts = [];
  await pacer.run(async () => starts.push(time));
  const controller = new AbortController();
  await assert.rejects(pacer.run(async () => {
    assert.fail("已取消的请求不应开始");
  }, { signal: controller.signal, onWait: () => controller.abort() }), { name: "AbortError" });
  await pacer.run(async () => starts.push(time));
  await pacer.run(async () => starts.push(time));
  assert.deepEqual(starts, [0, 1_250, 2_500]);
});

test("节流只重试本机明确未开始的请求，不重试已执行或上游失败", async () => {
  let time = 0;
  let attempts = 0;
  const pacer = createRequestPacer({
    now: () => time,
    delay: async (duration) => { time += duration; },
  });
  const localError = Object.assign(new Error("fixture local limit"), {
    code: "local_rate_limited",
    httpStatus: 429,
    rateLimit: { source: "site", scope: "page", not_started: true, retry_after_seconds: 1 },
  });
  const result = await pacer.run(async () => {
    attempts += 1;
    if (attempts === 1) throw localError;
    return "finished";
  });
  assert.equal(result, "finished");
  assert.equal(attempts, 2);
  assert.equal(time, 1_250);

  const startedError = Object.assign(new Error("fixture already started"), {
    ...localError,
    rateLimit: { ...localError.rateLimit, not_started: false },
  });
  attempts = 0;
  await assert.rejects(pacer.run(async () => {
    attempts += 1;
    throw startedError;
  }), (error) => error === startedError);
  assert.equal(attempts, 1);
});
