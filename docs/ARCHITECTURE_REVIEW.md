# 模块重构与功能审查

> 历史基线：本文描述 2026-12-05 的文件持久化版本。
> 当前 PostgreSQL、管理员与 Key 架构以
> [2026-12-06 架构说明](ARCHITECTURE_ADMIN_20261206.md) 为准。

日期：2026-12-05（Asia/Hong_Kong）。范围为 `sub-convert` 的完整工作台与控制台底层，不涉及付款。

本页记录模块设计；追加功能复审、遗漏修复与对应测试见 [REVIEW_20261205.md](REVIEW_20261205.md)，最终执行证据见 [VALIDATION.md](VALIDATION.md)。

## 设计决策

采用模块化单体：一个 Node 应用实例拥有一套任务集合、邮箱锁、队列、凭据存储和外部资源。HTTP 和两套 UI 调用同一批应用服务。当前本机应用不增加微服务、消息中间件、数据库或通用 DI 框架。

```text
网页五页 / 高级面板               HTTP 适配
  → 页面控制器 / 用例 hooks        → 任务应用服务
  → 纯领域规则                    → 状态与配置纯规则
  → API / 浏览器资源适配           → 存储 / 协议进程 / 邮件短信 / Sub2API
          ↑                               ↑
  workspace-controller             console/application
          组合、状态所有权、生命周期
```

`src/console-server.mjs` 仅解析启动参数、处理进程信号；`src/console/application.mjs` 创建独立服务并协调 start/close。`workspace-controller.mjs` 组合五页及共享账号存储；`AuthorizationConsole.jsx` 组合任务查询、选择、动作和配置 hooks。原巨型后端 runtime 已删除，旧闭包不作为隐藏实现保留。

| 入口 | 写前快照 | 当前 | 实际职责去向 |
| --- | ---: | ---: | --- |
| `console-server.mjs` | 4786 行 | 17 行 | 178 行应用组合及 console 分层服务 |
| `workspace-controller.mjs` | 3089 行 | 248 行 | 五页控制器、独立视图/对话框和共享资源 |
| `AuthorizationConsole.jsx` | 2305 行 | 249 行 | 任务与配置 hooks、模型、适配器、视图组件 |

写前行数直接从 135 条目的基准 ZIP 读取；当前行数与依赖从实际源码 AST 检查生成。

完整模块及本地依赖由 `node scripts/check-architecture.mjs --write-evidence` 从实际 AST 生成，当前为 136 个 JS/JSX 模块、255 条本地依赖，见 [module-graph.json](module-graph.json)。门禁检查本地 import、命名导出、循环、领域反向依赖、应用层直接文件 I/O、真实入口可达性和组合入口预算；行数只作辅助约束，职责与资源所有权另行人工审阅。

## 状态和资源所有权

| 所有者 | 持有状态 | 结束路径 |
| --- | --- | --- |
| `console/application.mjs` | 实例生命周期、服务及监听 | 幂等 close，启动失败回收，关闭后拒绝启动 |
| `job-service.mjs` | 唯一 jobs Map、邮箱命令与队列入口 | 暂停队列，取消任务，等待 pending 命令 |
| `job-execution.mjs` | 当前及旧 run 子进程、退出 Promise、代理退避 | 单任务 stop 等待退出；close 统一停止和等待收尾 |
| `job-persistence.mjs` | 原子写入及恢复扫描 Promise | 等待在途扫描及最后一笔落盘 |
| `sub2api-monitor-store.mjs` | 巡检配置快照及串行落盘队列 | 等待最后一次保存或清除，关闭后拒绝写入 |
| mail / sms / sub2api 服务 | 请求控制器、轮询、订单或巡检 | abort 在途请求，释放订单，取消计时器并等待清理 |
| `studio/core/accounts.mjs` | 唯一页面账号、选择集与输出格式 | 输入/选择变化协调兼容格式；dispose 解除订阅 |
| 各页面控制器 | 本页输入、显示、请求及运行代次 | 子生命周期清理，旧异步结果失效，待决对话框取消 |
| 高级面板 hooks | 查询、动作、配置 draft 与请求代次 | 弹窗关闭/卸载 abort，过期响应不能回写 |

## Standards

规范轴依据项目约束、SOLID/DRY/SIMPLE/YAGNI 及代码味道提示只读审阅，并由主代理审查实际改动。

| 原问题 | 本轮实现 | 验证位置 |
| --- | --- | --- |
| 后端大闭包与 HTTP、文件、协议、短信混合 | 分为 application/domain/infrastructure/http，组合入口只装配；无万能 context 或 Proxy/eval | `scripts/check-architecture.mjs` |
| 多实例共享或创建时即产生监听/轮询 | 一实例一状态，create/start/close 分离 | `test/console-runtime.mjs` |
| stop 只发终止信号，旧进程仍可写检查点 | 命令、删除、代理重启统一等待 execution.stop；超时升级 SIGKILL | `test/console-execution.mjs`、`test/console-runtime.mjs` |
| 销毁页面后待决对话框和文件读取继续存活 | 待决请求取消，文件/剪贴板结果按生命周期及代次提交 | `test/convert-lifecycle.mjs`、页面生命周期测试 |
| 子页面重复修改侧栏和其他页面摘要 | 根工作区持有侧栏，拆分页持有拆分摘要；记录更新通过唯一账号接口 | `test/convert-lifecycle.mjs` |
| 领域层发网络请求或清浏览器缓存 | 网络与浏览器 IO 归 api；并发工具归 lib | `test/studio-api.mjs`、`test/studio-concurrency.mjs` |
| 根组件包含全部表单与任务流程 | 视图组件、用例 hooks、纯模型、下载/存储适配器分别维护 | `web/src/authorization-console/` |
| 应用用例直接读写文件，分批合并在不同 UI 重复维护 | 文件和结果操作归专用适配器，浏览器共用纯分片与下载合并模块 | `console-storage`、`studio-client`、高级动作浏览器 |

## Spec

规格轴依据 [REFACTOR_PLAN.md](REFACTOR_PLAN.md)、写前 ZIP、参考网页 fixture 和原接口合同只读审阅。

| 触发问题 | 修正后的行为 | 验证位置 |
| --- | --- | --- |
| 旧 run 晚写、旧文件退出 0、新 run seed 写入竞争 | 每 run 独立临时路径；校验成功才发布；旧 run 只清自己的文件与事件 | `test/console-execution.mjs`、`test/job-output-generation.mjs` |
| 关闭时创建命令还在保存凭据 | 等待在途命令，保存后复核关闭状态，不提交新任务 | `test/console-runtime.mjs` |
| 删除目录期间查询恢复任务 | 删除完成前保留隐藏标记，扫描不能复活该任务 | `test/console-runtime.mjs` |
| 重构遗漏全自动登录参与统计 | 完整授权建立并完成自动化记录，保留人工输入资格规则 | `test/console-smoke.mjs` |
| 旧 refresh/代理回退或辅助结果覆盖新操作 | run/operation/queue 代次复核，回退与输入复用邮箱锁 | `test/console-job-commands.mjs`、`test/console-auxiliary.mjs` |
| 邮件错误状态未传给弹窗、保存无取消 | 返回本地错误，保存具备取消和过期保护 | `test/authorization-settings-browser.mjs` |
| 后端缩减页码，前端仍请求旧页 | 查询响应回写根组件 page | `use-job-query.mjs` |
| 设置切换后旧选项/保存响应改写新 draft | SMS、Sub2API、邮件分别取消请求并复核代次 | `test/authorization-settings-browser.mjs` |
| 创建失败遗留新凭据，或 metadata 未保存就被查询和调度 | 快照补偿事务与 `pendingCreation` 提交边界 | `test/job-factory-transaction.mjs` |
| 批量命令与上传首批无资格，后续合格账号被阻断 | 先筛资格后按 200 分片，仅移除明确成功批的选择 | `test/authorization-actions-browser.mjs` |

邮件设置在连接就绪时同步一次；手动保存使用单次请求，状态更新不再触发第二次 POST。图标替换限定到工作区节点及其 ownerDocument，跨文档挂载不会修改其他文档的图标。相应浏览器请求计数与工作区作用域测试已覆盖。

## 前后端功能对应

| 页面功能 | 实际执行位置 | 接口 |
| --- | --- | --- |
| 12 格式转换、拆分组合、邮箱 Token、ZIP | 页面控制器 → 凭据/邮箱领域及 ZIP 库 | 本地计算 |
| 本地 TOTP、页面 MFA 账户 | MFA 控制器 → OTP 与账户纯规则 | 本地计算 |
| OAuth 刷新 | 刷新 API → 本地 OAuth 适配 | `/api/v1/token/refresh` |
| 在线 MFA 查询 | MFA API → 本机密钥/已配置上游 | `/api/v1/mfa/lookup`、`/codes` |
| 重登、邮箱/手机续传、取消 | 重登 API → compat → 唯一任务服务 | `/api/v1/relogin` |
| 测活与一次认证恢复 | probe API → 本地网络适配 | `/api/v1/relogin/probe`、`/recovery` |
| 高级授权、日志、2FA 设置、密码添加 | 高级用例 hooks → console API → 同一任务服务 | `/api/jobs/*` |
| 短信、邮件、Sub2API 上传及巡检 | 各自配置 hooks → 管理设置合同 → 应用服务与外部客户端 | `/api/admin/settings`、`/api/sms-providers/*`、`/api/sub2api/*` |
| 完成结果回导 | 分页任务 ID → 下载合并 → `workspace.importCredentials` | `/api/jobs/download-batch` |

## 保留边界

登录协议、TLS/Python 运行时、系统凭据存储及第三方库沿用现有独立边界；本轮重点是控制台与工作台架构。Windows DPAPI/macOS Keychain 的平台行为继续由原测试验证；Linux 的系统凭据存储支持范围沿用上游。

参考网页提供前端实现与请求合同，未包含原站服务端。这里实现的是本地兼容服务。OAuth 检查保证输出及 claims 内部身份一致，不执行离线 JWT 签名验证；格式合同中显式 synthetic 元数据不作为有效服务端凭据。

本轮最终门禁、浏览器证据、截图和恢复指纹统一记录于 [VALIDATION.md](VALIDATION.md)。真实登录、Token 刷新、短信购买、模型测活、外部号池和自配 MFA 上游未实测。结论以可复现的检查和已知边界为准。

上一轮双轴审查的规范轴 3 项正式发现（含代理终止 P1）、规格轴 5 项正式发现均已修复。本次追加复审发现旧门禁仍遗漏部分交互和失败边界，不能把上一轮通过等同于全部功能已经穷尽验证；最终结论以最新复审报告和串行门禁为准。
