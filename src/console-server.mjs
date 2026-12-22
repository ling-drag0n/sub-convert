#!/usr/bin/env node
import { createConsoleApplication } from "./console/application.mjs";
import { parseConsoleArguments } from "./console/config.mjs";

const application = await createConsoleApplication(parseConsoleArguments());
let recoveryTimer;
let shutdownPromise;

const shutdown = (signal, exitCode = 0) => {
  process.exitCode = Math.max(Number(process.exitCode) || 0, exitCode);
  if (shutdownPromise) return shutdownPromise;
  clearInterval(recoveryTimer);
  // 给协议进程和持久化收尾留出时间，超时后交给容器重新建立完整生命周期。
  const deadline = setTimeout(() => {
    console.error(`[shutdown:${signal}] 资源清理超时，退出进程`);
    process.exit(1);
  }, 20_000);
  deadline.unref();
  shutdownPromise = application.close().catch((error) => {
    console.error(`[shutdown:${signal}] ${error.message}`);
    process.exitCode = 1;
  }).finally(() => {
    clearTimeout(deadline);
  });
  return shutdownPromise;
};

process.once("SIGINT", () => { void shutdown("SIGINT"); });
process.once("SIGTERM", () => { void shutdown("SIGTERM"); });

await application.start();

// 数据库失效后应用层保持故障闭合；CLI 退出，由 supervisor 启动新实例重新取锁。
recoveryTimer = setInterval(() => {
  const state = application.getState();
  if (!state.started || state.shuttingDown || state.backendReady) return;
  console.error("[fatal] 数据库连接失效，清理后退出以重新启动完整实例");
  void shutdown("database-unavailable", 1);
}, 1_000);
recoveryTimer.unref();
