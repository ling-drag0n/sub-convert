# 并发、容量与可配置项专项复核

日期：2026-12-05（Asia/Hong_Kong）。对象：`sub-convert`。

结论：功能回归与本机模拟并发验证通过，仍有明确的容量边界。当前没有真实协议链路的持续负载、稳定吞吐量或容量 SLA 证据。此前功能验收通过，不等于每个异常分支都已覆盖。

## 范围与依据

- 主代理使用 `code-review`、`coldbrew-builder` 流程，三个独立上下文分别检查后端资源、前端配置、HTTP/查询规模。
- YCE 检索退出码 0，`gate.may_analyze_or_edit_code=true`，结果已完整读取至 EOF。
- 本轮只修改执行器的失败调度，以及对应回归；前端并发选项和后端 20 槽配置均保持当前行为。
- 本地测试使用独立临时目录、随机监听端口、虚构 `example.test` 账号和模拟协议子进程。
- 现有 `127.0.0.1:4400` 服务未重启；本轮后端修复在下次服务重启后生效。

YCE 收据：

```text
C:\Users\dragon\AppData\Local\Temp\yce-results\yce-search-20261205T111457-118532-45c740.xml
34331 bytes
SHA256 461077738c88073f3add918d6cb7969952dcf5adf49636bb194815a134d7afe7
```

修改前源码快照：

```text
../artifacts/sub-convert-before-capacity-review-20261205.zip
252 项
SHA256 226B84B22B071B9752AFAF52496A7211DBC066BDC5CAA3133AB5B8FA2C8B9419
```

## Standards：规范与资源审查

### 已修复：失败后槽位释放，但剩余队列未被唤醒

执行器原先在准备阶段失败后调用 `fail()`，随后通过 `currentQueueRun()` 判断是否继续调度。`fail()` 已把状态改为终态 `failed`，而该判断要求任务仍非终态，导致这条分支始终跳过调度。同步启动异常、输出准备失败均可触发；异步子进程 `error` 路径也遗漏调度。

最小回归实际复现：20 个活跃任务同时准备失败后，第 21 个仍保持 `queued`；同步和异步启动异常后的调度计数均为 0。

修复：

- `src/console/application/job-execution.mjs:158`：保留准备代次守卫；失败处理的 `finally` 在实例仍开放时推进队列。
- `src/console/application/job-execution.mjs:280`：子进程 `error` 路径保留 run/operation/关闭守卫，在失败处理后同样推进队列。
- 不再以失败任务是否仍活跃作为继续调度的条件；真实可用槽位仍由队列统一计算。

新增 4 个回归位于 `test/console-execution.mjs:113` 起，覆盖全部槽位准备失败、同步启动异常、异步报错与关闭、旧准备代次晚失败。修复前三项实际失败，修复后全部通过。

本次执行还暴露两个旧 seed 测试依赖固定 10 ms 等待的时序问题，改为等待 `onFailure` 完成通知，并设置 5 秒超时，原结果和文件断言保留。

独立只读复核未发现该修复引入新的确定性阻断。

### 尚存的容量边界

| 位置 | 已确认行为 | 规模扩大时的影响 |
| --- | --- | --- |
| `application/job-service.mjs:147` | 单次批量最多 500 行，内部 `Promise.all` 创建 | 20 槽不限制创建期间的凭据、目录和元数据操作 |
| `credential-store.mjs:63`、`:316` | 含密码/TOTP/代理的 Windows 凭据保存使用异步 PowerShell 子进程，没有统一并发池和进程超时 | 批量保存可产生大量凭据子进程；挂起时可拖长关闭 |
| `application/job-queue.mjs:57` | 队列没有累计长度上限 | 执行限额不构成全局入队背压 |
| `application/job-service.mjs:60`、`:93`、`:112` | 查询排序全量任务；逐条计算排队位置；分页仍返回全部 `selection` | CPU、临时对象和响应体随历史/排队任务数增长 |
| `infrastructure/job-persistence.mjs:567` | 扫描单飞、2 秒节流；未知任务目录使用 `Promise.all` 恢复 | 首次恢复没有目录并发池，目录数增加会放大 IO |
| `studio-compat.mjs:222` | 刷新、测活、在线 MFA 跟踪请求与取消，没有统一服务端并发信号量 | 多标签页或多个调用方可叠加普通网络请求 |
| `studio-compat.mjs:275` | 返回 `20/60` 开始频率提示，实际计数/等待在浏览器 pacer | 响应头本身不执行服务端频率限制 |
| `application/job-service.mjs:255`、持久化和凭据端口 | 等待在途操作结束，没有整个关闭流程的统一截止时间 | 协议子进程的强制终止超时不等于整个应用关闭耗时有界 |
| `console/application.mjs:36` | jobs Map、邮箱锁和队列属于单个实例 | 多实例没有共同的总限额或跨进程锁；共享数据目录的扩容未验收 |

Windows 凭据实现使用异步 `spawn`，没有证据显示它通过 `spawnSync` 阻塞事件循环。其风险是进程资源与缺少截止时间，应与同步阻塞区分。

查询复杂度：`list()` 约为 `O(n log n)`，`find(email)` 复用同一排序；返回 `p` 个排队任务时，`present()` 额外重复约 `p` 次筛选排序。批量创建的邮箱查询约为 `O(k · n log n)`。这些是源码推导，不是吞吐量测量。

## Spec：功能与用户控制

| 功能 | 现在可调的值 | 生效范围与入口 |
| --- | --- | --- |
| 失效重登 | 1 或 2 | 失效重登页「执行模式」；`workspace-template.mjs:440`，`relogin-controller.mjs:1254` |
| 模型测活 | 1 或 2 | 同页「测活模式」；`workspace-template.mjs:491`，`relogin-controller.mjs:1260` |
| 页面 Token 刷新 | 固定 2 个 refresh-token 分组 | `convert-controller.mjs:413`；没有用户并发设置 |
| 后端授权任务 | 固定 20 槽 | `src/console/config.mjs:50`；当前没有 UI、CLI 或环境变量入口，修改源码并重启后生效 |
| Sub2API「并发数」 | 可空；本地校验 0–10000 的整数 | 上传给远端账号的 `concurrency` 字段，不控制本地授权或上传请求数量；远端解释以其接口为准 |

重登/测活页面把其他并发值归一为 1，见 `web/src/studio/lib/concurrency.mjs:1`。人工验证码弹窗仍串行；同邮箱在页面队列和后端邮箱锁下串行。设置属于当前工作区，多个标签页各自持有页面并发状态。

后端 20 槽覆盖完整授权、任务式刷新、2FA 设置、密码添加，以及测活恢复中触发的重新授权。排队任务不占槽，等待密码/邮箱码/MFA/手机号/手机码的任务继续占槽，见 `src/console/domain/job-state.mjs:19`。

页面 Token 刷新、普通测活和在线 MFA 直接走网络适配器，未统一纳入这 20 槽。Sub2API 上传的前端 ID 分片为每批 200 条、顺序提交；账号的远端 `concurrency` 与此无关。

在线 MFA 的页面请求会在下一次查询或销毁时取消；本地 TOTP、格式转换、拆分和邮箱 Token 在页面内计算。这些指标应与协议子进程数分开衡量。

## 本地模拟并发实测

最新结果时间：`2026-12-05T11:33:18.801Z`。环境：Windows、Node `v22.23.2`、i5-11400H、12 个逻辑 CPU、15.85 GiB 内存。

| 场景 | 实际结果 |
| --- | --- |
| 一次提交 60 个任务 | 20 个活跃、40 个排队，真实 Node 模拟子进程峰值 20 |
| 分波提交虚构验证码 | 60/60 完成；峰值保持 20 |
| 100 个同邮箱并发创建请求 | 仅 1 个 201，返回同一任务 ID |
| 20 个运行、20 个排队后全部取消 | 40 个取消，运行与排队均归零，子进程归零 |
| 20 个运行、20 个排队时关闭实例 | 关闭完成，子进程归零 |
| 活跃队列下同时发出 100 次列表请求 | 全部成功；本次 p95 249.25 ms |
| 200 条历史，20 路并发共 100 次列表请求 | p95 75.00 ms；每次 69065 字节，20 条展示行 + 200 条选择索引 |
| 1000 条历史，20 路并发共 100 次列表请求 | p95 357.84 ms；每次 249868 字节，20 条展示行 + 1000 条选择索引 |

主测试进程峰值 RSS 156.39 MiB，仅计算父进程，不包含子进程、Python、TLS runtime 或浏览器内存。整个实验的事件循环延迟 p95 为 532.68 ms，包含恢复和短时请求洪峰；没有拆分成稳态指标。

客户端和服务端在同一测试进程、同一台机器。上表是有界短时实验，不是持续容量、公网延迟、真实登录成功率或上游限流验收，也未据此换算 QPS。实际授权还会使用 Python/curl_cffi 与辅助 JS runtime；凭据存储在测试中注入内存实现，真实 DPAPI 和外部服务未包含。

## 验证与复现

本轮实际执行：

```text
node --test test/console-execution.mjs test/studio-concurrency.mjs
30/30 passed

npm run check:architecture
136 modules / 255 localDependencies
0 cycles / unresolvedImports / invalidNamedImports / domainBoundaryViolations / unreachableProductModules

npm run check:refactor
110/110 passed

npm run check:studio
107/107 passed

node tmp/capacity-review-20261205.mjs
passed=true / peakChildren=20 / liveChildrenAtEnd=0 / cleanupFailures=[]

node test/console-job-lock-smoke.mjs
passed

node test/console-restore-shutdown-smoke.mjs
passed
```

原始证据：

- `tmp/capacity-review-20261205-result.json`
- `tmp/capacity-review-refactor-20261205.log`
- `tmp/capacity-review-studio-20261205.log`
- `tmp/capacity-review-lock-20261205.log`
- `tmp/capacity-review-shutdown-20261205.log`

本轮未修改前端，未重复运行全部浏览器和构建门禁；上一轮完整门禁的执行证据保留在 `VALIDATION.md`。完整 UI 回归通过与本次容量边界应分开理解。

后续容量建设优先级：独立配置授权槽位与请求速率、限制累计队列长度、为凭据及恢复扫描设置并发池、降低全量查询/选择索引成本、明确长请求与关闭截止时间，再在实际协议及目标硬件上进行持续负载验收。
