# 最终完整 Review（2026-12-06）

本文件保留管理端初次接入阶段的历史验收结果。后续双数据库架构以
[存储说明](STORAGE.md) 为准，本次 Git 基线以
[提交前验收记录](PRECOMMIT_REVIEW_20261206.md) 为准。

## 结论

当前实现是精简的模块化单体：

```text
浏览器（五页工作台 / 管理端）
        │ Cookie Session + CSRF
Node.js ESM 单实例调度
├─ access：管理员、Key、访客、模块策略、网络准入
├─ HTTP：路由、错误合同、NDJSON
├─ application：任务用例、队列、邮箱锁、协议执行、巡检
├─ domain：状态、资格、公共投影、配置规则
└─ infrastructure：PostgreSQL、AES-GCM、私有文件、协议进程
        │
PostgreSQL + 私有结果目录 + 独立主密钥
```

没有新增 Redis、消息队列、微服务、角色/租户、注册或通用权限框架。
PostgreSQL 是唯一元数据源；内存 Map 只保存排队和运行中的实体。

## 本轮真正修复的缺陷

### 1. 撤权收尾竞态

撤权、停用、轮换、到期、模块关闭、用户取消、管理员取消或删除，在等待
邮箱锁之前先使 `runId/queueRunId` 失效并进入 `canceling`。收尾阶段保留
运行记录，直到发布文件和元数据写入的 Promise 完成；旧运行不能再写入新状态。

关键位置：

- `src/console/application/job-commands.mjs`
- `src/console/application/job-service.mjs`
- `src/console/application/job-execution.mjs`
- `src/job-output.mjs`

`publishRunOutput()` 在读取、建目录和替换文件前均重新检查当前运行身份；
完成元数据保存后、`onSuccess()` 前再次检查代次和模块权限。

### 2. 已生效密码/2FA 的恢复材料丢失

密码或 2FA 已经在上游生效、但凭据或元数据写入失败时，不能走普通失败恢复
分支。现在任务进入 `finalizing`，保留：

- 原 `operationId`
- `pendingNewPassword`
- `totpSetupResumesAuthorization/passwordAddResumesAuthorization`
- 私有结果文件

重启恢复或后续补偿收尾仍可完成持久化。不会调用会删除结果文件的
`restorePassword/restoreTotp`。

### 3. Key 生命周期合同

- `POST /api/admin/keys/:id/revoke` 是单向撤销。
- `PATCH` 不再接受 `revoked` 字段。
- 已撤销 Key 不能编辑或轮换。
- 停用仍可再次启用。
- SQL 更新带 `revoked = false` 条件，避免并发恢复。

### 4. 前端能力与错误语义

- 模块 403 只刷新 bootstrap 能力，不重放业务请求。
- Origin/CSRF 403 不刷新身份。
- 失效 Key 进入显式 invalid，不自动降级访客。
- 刷新接口保留 HTTP `status/code/message`，只把真实网络异常归类为
  `network_error`。
- 行级“刷新授权/重新授权”按钮遵循 `token_refresh/authorization` 能力；
 取消按钮不依赖授权模块。

### 5. 管理端控制

- Key 轮换和撤销有明确确认。
- 全局任务支持取消、删除；删除有确认。
- 主动 AbortError 不显示为失败。
- 七模块策略、Key 模块编辑、启停、有效期、并发、轮换和撤销均有 UI
  对应后端路由。

## 七模块真实合同矩阵

`test/access-module-matrix.mjs` 使用真实 PostgreSQL schema、真实 HTTP 和本地
`fetchImpl/spawnImpl` stub，覆盖 7 模块 × `off/key/public` ×
`admin/key-with-module/key-without-module/guest`，共 86 个准入断言：

| 模块 | HTTP 入口 |
| --- | --- |
| authorization | `POST /api/jobs` |
| token_refresh | `POST /api/v1/token/refresh` |
| probe | `POST /api/v1/relogin/probe` |
| online_mfa | `POST /api/v1/mfa/lookup` |
| account_setup | `POST /api/jobs/:id/setup-2fa` |
| sms | `POST /api/jobs/:id/sms-number` |
| sub2api_upload | `POST /api/sub2api/upload` |

矩阵另外验证了 Key 工作区隔离、编辑 Key 模块后现有会话立即生效，以及
`off` 对管理员同样生效。Sub2API 自动巡检仍严格限定为 `admin:admin`；
Key 只允许手动上传。

## 最终验证证据

执行命令：

```powershell
$env:SUB_CONVERT_TEST_DATABASE_URL = `
  "postgresql://postgres:fixture-only@127.0.0.1:49936/sub_convert_test"
npm run verify
```

最终结果（`tmp/final-review-verify-final.log`）：

| 检查 | 结果 |
| --- | --- |
| `check:architecture` | 141 modules，0 cycles/unresolved/domain violations |
| `check:bootstrap` | 通过 |
| `test:access` | 32/32，0 跳过 |
| `test:database` | 24/24，0 跳过 |
| `check:studio` | 112/112，0 跳过 |
| `check:refactor` | 113/113，0 跳过 |
| `check` | 语法、存储、协议和 smoke 全通过 |
| `build` | Vite 构建通过 |
| `test:production` | 6/6 |
| `test:ui` | 五页 133 assertions、管理端真实流程、320/768/1024/1440 |
| `reference:verify` | 参考快照与样式指纹通过 |

`.github/workflows/check.yml` 现在分为：

- Linux + PostgreSQL 18 service container + Chromium：执行完整 `npm run verify`。
- Windows：执行 Python 依赖、`npm run check` 和前端构建。

专项证据：

- `tmp/final-review-recovery.log`：执行器/辅助收尾 + 真实 PostgreSQL 撤权
  场景 48/48。
- `tmp/final-review-matrix.log`：七模块真实矩阵 86 assertions。
- `tmp/final-review-client-ui.log`：客户端合同与行级能力 UI 19 tests。
- `tmp/final-review-capacity-final.log`：10,000 条历史任务、100 并发、
  1,000 次带会话 HTTP 列表请求，0 errors；应用连接池峰值 10/10，
  P50 224.20ms、P95 247.96ms。
- `tmp/final-review-publish-reproduction.log`：最初竞态红测记录。
- `tmp/final-review-revocation-reproduction.log`：撤销可恢复红测记录。

## 明确边界

- 未执行真实 OAuth、真实账号、真实短信、真实 Sub2API 上游联调。
- 容量报告描述当前机器上的 PostgreSQL 元数据列表接口，不等于 OAuth 或
  短信上游吞吐。
- 当前仍是单调度实例；数据库 advisory lock 阻止同一数据库运行第二个调度器。
