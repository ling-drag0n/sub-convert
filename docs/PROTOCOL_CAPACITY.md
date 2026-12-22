# 协议进程容量预算

`src/console/infrastructure/protocol-capacity.mjs` 提供协议任务的资源感知
并发上限计算。它只负责采样和计算，不负责启动、排队或杀死协议进程。

## 计算模型

每个协议任务按保守预算占用：

- `SUB_CONVERT_PROTOCOL_TASK_PIDS`：20 个 task/pid；
- `SUB_CONVERT_PROTOCOL_TASK_MEMORY_MB`：160 MiB；
- `SUB_CONVERT_PROTOCOL_PIDS_RESERVE`：32 个 task；
- `SUB_CONVERT_PROTOCOL_MEMORY_RESERVE_MB`：256 MiB；
- `SUB_CONVERT_PROTOCOL_CPU_FACTOR`：每个 CPU 配额可支持的协议槽倍数；
- `SUB_CONVERT_PROTOCOL_ABSOLUTE_CAP`：协议槽绝对上限，默认 64；
- `SUB_CONVERT_PROTOCOL_CAPACITY_REFRESH_MS`：动态采样周期，默认 1000ms。

首次有效采样会记录服务自身和初始外部用量作为 baseline。后续计算使用：

```text
used = max(measuredCurrent, baseline + active * taskBudget)
```

baseline 会按 `min(initial, current)` 收缩，因此外部进程释放资源后容量可以恢复。
`active` 表示调用方当前已运行和已预留的全部槽位；已运行进程已经反映在
`pids.current` 和 `memory.current` 中，但公式使用 `max(measuredCurrent,
baseline + active * taskBudget)`，不会因为传入全部 active 而重复扣除。

`limit` 是有效的全局总槽位，`availableSlots` 是扣除 active 预留后的可启动槽位：

```text
headroom = floor((max - reserve - used) / taskBudget)
limit = min(configuredLimit, cpuLimit, absoluteCap, active + headroom)
availableSlots = max(0, limit - active)
```

`limit` 可以小于 `active`，这只会阻止新任务启动，不会杀死现有任务。
首次有效采样完成前采用保守值 `limit=0`。

## API

```js
const capacity = createProtocolCapacity();
await capacity.start((snapshot) => {
  // 容量变化时通知队列继续调度
});
const snapshot = capacity.snapshot({ configuredLimit: 20, active: 3 });
await capacity.close();
```

返回的快照包含：

- `limit`：有效的全局总协议槽；
- `availableSlots`：扣除 `active` 后的可用协议槽；
- `effectiveLimit`：兼容字段，值等于 `limit`；
- `reason`：`configured`、`pids`、`memory`、`cpu` 等限制来源；
- `resources`：最近一次采样的 cgroup、主机资源和计算预算。

Linux 优先读取当前进程在 `/proc/self/cgroup` 中声明的 cgroup v2；找不到时读取
cgroup v1，并把嵌套路径安全拼接到 `/sys/fs/cgroup`。只有 `/proc/self/cgroup`
缺失时才回退到 cgroup 顶层目录；当前嵌套组不可读时不会误用顶层宽限额。
缺少或畸形的 cgroup 文件会回退到主机 CPU 和内存信息，不返回 `NaN` 或
`Infinity`。主机 CPU 优先使用 `os.availableParallelism()`，再回退到
`os.cpus().length`；cgroup CPU quota 仍会作为更严格的上限，零 quota 表示零容量。
嵌套 cgroup 同时读取可见父组的约束；PID、内存按父组剩余空间折算，
包含兄弟进程的资源压力，而非只比较 `max`。内存同时受宿主可用量限制，
CPU 同时受 quota 和当前进程 affinity 限制。快照中的 `max` 是折算后的有效预算。

## 20 槽与 pids_limit=256

实测一个通用进程树约占：

```text
Node runtime 7 threads + 协议 Node 7 threads + Python 1 thread = 15 tasks
```

若按每个登录都独立包含完整进程树计算：

```text
20 * 15 = 300 > 256
```

因此生产配置必须使用资源预算限制协议槽，不能直接把配置的 20 视为可用并发。

## 生命周期与验证范围

- Linux 使用统一 PGID，异常退出、取消和超时回收整个协议进程组。
  容器保留 `init: true`，由 init 回收已退出后代，避免僵尸进程残留。
- Windows 在 root 存活时使用 `taskkill /T /F`；root 已退出时返回
  `cleanupVerified:false`，并写入 `[process-cleanup]` 日志。
  这不是 Windows Job Object 级别的异常退出后代回收保证。
- macOS/BSD 使用有界 `ps` 快照替代 `/proc`；解析单测已覆盖，
  本轮没有这些系统的实机验证。
- Python 探测默认每候选 5 秒，超时后最多再等 1 秒确认退出。
  未确认清理时不再探测下一候选。TLS 启动最终 deadline 为 15 秒；
  执行器终止/树清理最终 deadline 默认各 12 秒。

`npm run test:protocol-runtime` 执行本地运行时回归；
`npm run bench:protocol-queue -- --tasks 1000 --concurrency 32`
只测模拟任务的队列吞吐，不代表真实上游授权吞吐。
