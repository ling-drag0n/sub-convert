# 授权运行时修复与并发验收

## 本轮改动

本轮保留仓库已有未提交修改，没有重置、提交或部署生产服务。
改动范围是运行时资源、传输生命周期、进程回收、队列准入及诊断。
未修改安全挑战求解或令牌生成算法。

### Python 与传输层

- `src/python-runtime.mjs`：异步解释器探测、成功缓存、并发 single-flight；
  显式路径失败不回退。区分缺失环境、探测超时、进程/文件描述符资源耗尽。
- 探测超时发送 SIGKILL，最多再等 1 秒确认 close；未确认不继续下一候选。
- `src/tls-transport.mjs`：首次启动单飞、启动最终 deadline、有界 pending
  和响应大小、stdin 错误处理、AbortSignal、迟到响应丢弃。
- 传输超时作废整轮有状态 worker，并等待树清理；不会只 reject 而继续执行旧操作。
- `prepareProxy` 只包装明确网络错误；Python 缺失和资源不足不进入代理重试循环。
- 正常 HTTP 200 邮箱页透传 CDN header 时不误报；明确验证页仍停止当前任务。
- `src/tls_transport.py`：错误保留 operation、errno、异常类型和最多 5 帧文件行号；
  不输出源码或 locals，修复畸形 NDJSON 复用旧 request id。

### 进程回收

- `src/process-tree.mjs`、`protocol-runner.mjs`：Linux 同一协议任务使用同一
  PGID，managed TLS worker 不再创建第二个独立进程组。
- 正常结束、异常信号、取消和超时统一回收；SIGTERM 超时升级 SIGKILL；
  等待后代退出而非只等待 root。zombie 不算活跃进程。
- runner 主动终止复用 cleanup Promise；自定义终止实现同步触发 exit/close
  也不会重入默认 taskkill。
- 执行器等待 terminate、root close、cleanup；给终止与清理增加最终 deadline。
  保留 runId / queueRunId / operationId 防迟到覆盖。
- SIGABRT 等异常信号记录 mode、stage、code、signal、终止意图和有界脱敏 stderr。
- 主操作失败后清理再失败时，保留原始错误，不用清理错误掩盖验证中止原因。

### 资源感知并发

- `protocol-capacity.mjs` 接入应用启动、资源变化调度、关闭和状态快照。
- 同时限制管理员上限、CPU、内存、PID/线程预算及绝对上限。
- 支持 cgroup v1/v2、当前嵌套组、可见父组剩余资源、宿主内存和 CPU affinity。
- `limit` 是全局总槽；active 包括已运行和预留，避免重复扣除。
- 队列使用活跃 Set 与 scope/email 计数，减少逐任务全 Map 扫描。
- 持久化后再次检查资源、权限、网络与工作区额度；不足时撤回未启动预留并等待。
- `.env` 样例、生产 Compose 和容量文档同步更新；未提高现有默认权限额度。

## 真实验证

以下结果来自本地 fixture、loopback 或断网容器，没有使用真实账户授权。

| 验证 | 结果 |
| --- | --- |
| `npm run test:protocol-runtime` | 143 passed，2 个 Linux 专用测试在 Windows 跳过，0 failed |
| 断网 Linux 容器进程模型/进程树/runner/容量测试 | 47 passed，0 failed |
| 运行时、命令、指纹准入、并发竞态、辅助任务、生命周期、SQLite 容量回归 | 64 passed |
| 额外 web-session 与运行时组合回归 | 82 passed |
| `node test/protocol-smoke.mjs` | passed |
| `node test/tls-transport.mjs` | passed |
| `python test/tls-worker-errors.py` | 3 passed |
| `python -m py_compile src/tls_transport.py` | passed |
| `node scripts/check-architecture.mjs` | passed；0 循环、0 未解析导入、0 层级违规 |
| `npm run build`、`git diff --check` | passed |

生产构建仍有既有前端 chunk 大于 500 kB 的提示；本轮没有修改前端分包。

Linux 进程模型使用真实子进程模拟协议、worker 和 runtime：
验证 managed PGID 相同、SIGABRT 后无活跃后代、TLS close 回收完整 worker 子树。
容器使用 `--network none --init --pids-limit 256 --memory 1536m --cpus 2`。
相同资源约束下容量采样得到配置 20、有效 4，CPU 是限制来源。

## 本地模拟队列基准

命令：

```text
node scripts/bench-protocol-queue.mjs --tasks 1000 --concurrency 32 --task-ms 2
node scripts/bench-protocol-queue.mjs --tasks 1000 --concurrency 64 --task-ms 2
node scripts/bench-protocol-queue.mjs --tasks 10000 --concurrency 64 --task-ms 2
```

| 任务数/并发 | 耗时 | 峰值活跃/错误 | 模拟吞吐 |
| --- | --- | --- | --- |
| 1000 / 32 | 428 ms | 32 / 0 | 2336.45 tasks/s |
| 1000 / 64 | 271 ms | 64 / 0 | 3690.04 tasks/s |
| 10000 / 64 | 11579 ms | 64 / 0 | 863.63 tasks/s |

1000/32 排队 p95 为 393.05 ms；1000/64 为 223.47 ms；
10000/64 为 11339.86 ms。较大队列仍有扫描和排序成本，
上述结果只衡量调度器模型，不代表真实登录成功率、网络吞吐或机器最佳参数。
没有把模拟 64 并发当作默认生产并发；真实启动仍经过资源预算和工作区额度。

## 尚未现场验证的边界

- 用户原始 SIGABRT 的原生崩溃触发点未在故障机重现。已补资源准入、退出清理与
  诊断，但不能把这些验证解释为已确定所有 SIGABRT 的同一个根因。
- Windows root 已退出时，taskkill 不再有有效树入口；返回并记录
  `cleanupVerified:false`。当前没有引入 Windows Job Object 强回收机制。
- macOS/BSD 的 `ps` 解析有单测，本轮没有这些系统的实机运行验证。
- 本轮未执行完整 PostgreSQL/浏览器全矩阵，也未进行真实上游批量授权测试。
