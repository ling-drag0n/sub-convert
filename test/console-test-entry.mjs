// Windows 的 child.kill("SIGTERM") 会直接终止进程。测试通过父子 IPC 触发
// 同一个信号处理器，验证真正的任务保存和优雅关闭，不改动生产服务入口。
process.on("message", (message) => {
  if (message?.type === "test-shutdown") {
    process.emit("SIGTERM");
    process.disconnect?.();
  }
});
await import("../src/console-server.mjs");
