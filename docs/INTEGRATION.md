# Sub Convert 前后端集成

## 页面与业务边界

```text
web/index.html → main.jsx
  ├─ studio/workspace-controller.mjs：显式挂载与五页组合
  │    ├─ controllers/：转换、拆分、邮箱 Token、重登、MFA
  │    ├─ core/：唯一共享账号集、资源生命周期、通知、下载
  │    ├─ views/、workspace-template/elements.mjs：页面呈现
  │    ├─ domain/：凭据、转换、MFA、重登纯规则
  │    ├─ api/：刷新、MFA、重登、测活及浏览器请求
  │    └─ lib/：输入、并发、节流
  ├─ vendor/：ZIP、图标与 OTP 第三方代码
  ├─ api/studio-client.mjs → console-client.mjs：唯一鉴权入口
  └─ studio/advanced-launcher.mjs → 点击后加载 advanced-console.jsx
       └─ AuthorizationConsole.jsx：组合入口
            └─ authorization-console/：用例 hooks、视图、模型、适配器

console-server.mjs → console/application.mjs
  ├─ config.mjs：CLI、环境与实例配置
  ├─ application/：唯一任务服务、队列、邮箱锁、执行器、命令
  │    ├─ mail-automation / sms-automation：请求与轮询
  │    ├─ sub2api-service：上传、巡检、修复
  │    └─ job-outcomes：下载与批量输出
  ├─ domain/：状态、任务投影、配置与恢复规则
  ├─ infrastructure/：文件、凭据、协议进程、HTTP 与外部客户端
  └─ http/console-api.mjs：HTTP 合同 → 应用用例

同源 API 和页面
  ├─ access/service.mjs：Cookie 会话、CSRF、管理员与模块权限
  ├─ access/network-admission.mjs：短网络操作的可取消并发许可
  ├─ console/application.mjs：数据库、任务与外部资源组合
  ├─ studio-compat.mjs：网页请求合同 → 同一批本机任务
  ├─ job-output.mjs → oauth-result.mjs：本次运行结果与身份校验
  ├─ studio-network.mjs → studio-network/：HTTP、OAuth、MFA、测活
  └─ web-server.mjs：开发 HMR / 生产 dist
```

页面业务请求均为同源路径。`studioFetch` 只接受本站 API 和清空页面隐私状态的固定路径，不修改全局 `window.fetch`。五页、高级面板和管理端共用 `console-client.mjs` 的身份与能力状态。

`/api/bootstrap` 返回身份、模块能力、资源上限与 CSRF，不返回全局访问令牌。
HttpOnly Cookie 由服务端设置；写请求携带 `x-csrf-token`。本地转换不创建匿名会话，
只有调用已公开的后端功能才创建访客工作区。401 保持身份失效，不自动降级访客，
不自动重放授权操作。Key 切换、退出使旧后台请求和响应失效，页面本地输入保留。

`mountWorkspace(root)` 返回 `importCredentials/navigate/notify/addViewAction/dispose`。高级面板通过这些接口交互；不写隐藏输入框、不模拟 DOM 事件或点击导航。主入口退出或 HMR 更新时调用 `dispose` 清理事件、定时器与在途请求。

各页面控制器拥有本页输入及运行状态，通过账号存储的业务接口订阅和更新共享记录。转换、拆分及邮箱 Token 不再各自维护账号副本；重登和高级面板结果通过同一存储回导。对象 URL、监听、计时器和 AbortController 归属具体页面或工作区生命周期。

`accounts.mjs` 同时拥有账号、选择集和当前输出格式。导入、刷新或选择变化后协调共同兼容格式：优先保留当前格式，其次 Sub2API、通用凭据及其他兼容格式。多账号 Claude 原生格式允许逐账号 ZIP，合并操作按格式合同禁用。

高级面板将任务查询、选择、创建、命令、批量操作与导出分开；短信、邮件和 Sub2API 设置分别管理 draft 与请求代次。关闭弹窗或切换配置使旧响应失效；关闭高级面板会取消尚未完成的浏览器请求和授权结果导入，已经在服务端运行的任务继续由任务服务管理。

初始化请求由鉴权客户端合并，具有 8 秒超时和显式重试；单个消费者取消不影响其他页面的初始化。任务行状态改变时取消旧请求并复位提交状态；日志在上一次请求结束后安排下一次轮询。

### 启动和访问

- `npm run dev` 动态加载 Vite；`npm start` 读取 `web/dist`，缺少构建时直接指出缺失路径。
- 必须配置 PostgreSQL 和应用主密钥，并显式执行迁移与管理员初始化，见
  [部署指南](ADMIN_DEPLOYMENT.md)。页面始终公开，后台按模块策略授权；
  `ONBOARDING_ACCESS_TOKEN`、Basic/Bearer 与 `x-console-token` 不再授权。
- HTTPS 部署设置 `SUB_CONVERT_ORIGIN`；服务端不信任任意转发头推断可信来源。
- 生产静态服务支持 GET/HEAD、SPA 回退、版本资源缓存、路径和真实文件位置检查。React、高级控制台 JS/CSS 在用户打开面板后才加载。

### 后端实例生命周期

`createConsoleApplication(options)` 只组合独立实例，不监听、不启动轮询或协议进程。`start()` 初始化存储、恢复任务、创建 Web 服务并监听，然后启动队列与巡检。重复调用 `start()` 共享同一次启动；已关闭或启动失败的实例保持关闭状态。

`close()` 幂等：先暂停队列，拒绝新命令，中断邮件、短信、Sub2API 及兼容请求，再等待任务命令、协议子进程与原子写入收尾，最后关闭 Web/HTTP 并清理邮箱锁。

新任务创建先准备私有目录，在同一 SQL 事务中保存任务、工作区归属与加密凭据。
事务提交前不进入运行 Map、不启动进程；失败回滚 SQL 并清理本次目录。
关闭会等待已接受的创建命令，再取消其中提交成功的任务。

所有入口共享同一个应用任务服务。工作区归属来自服务端 Principal；
任务、凭据、日志、下载和挑战不接受请求正文中的 scope 作为授权依据。
Map 只保留排队和运行对象，历史列表直接读取数据库公共投影。
任务命令和异步结果通过邮箱锁及 `operationId/runId/queueRunId` 区分操作与运行；
过期响应不覆盖新操作。协议输出解释、子进程管理、落盘恢复和 HTTP 返回各有独立职责。

应用持有专用连接上的 advisory lock，避免第二个调度实例使用同一数据库。
丢失锁或数据库不可用时停止后台准入、协议和在途网络操作；live 仍为 200，
ready 为 503，静态页面与纯本地工具保持可用。恢复需要重新启动应用，不自动降级为全开放模式。

## 管理与 Key 合同

- `/admin` 懒加载管理界面；一个管理员，无注册、角色、租户或计费。
- 七个后端模块统一定义于 `shared/access-contract.mjs`，
  策略为 `off / key / public`。纯本地工具不属于这些权限。
- 一个 Key 一个共享工作区，不同 Key 与不同访客隔离。
- Key 只在创建或轮换时展示明文；数据库保存摘要。
- 停用、撤销、到期或模块关闭取消相关工作；下调并发仅暂停新准入。
- 协议池、短网络池和每 Key 并发共同检查；配置入口为管理员资源设置。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/api/bootstrap` | 当前身份、能力、CSRF，不含平台秘密 |
| POST / DELETE | `/api/auth/key-session` | Key 登录 / 显式退出 |
| POST | `/api/auth/guest-session` | 公开后端功能的隔离访客会话 |
| POST / DELETE | `/api/admin/session` | 管理员登录 / 退出 |
| GET / POST | `/api/admin/keys` | Key 列表 / 创建 |
| PATCH | `/api/admin/keys/:id` | 名称、模块、有效期、启停与并发 |
| POST | `/api/admin/keys/:id/rotate`、`/revoke` | 轮换 / 撤销 |
| GET / PATCH | `/api/admin/settings` | 脱敏配置 / 更新 |
| GET | `/api/admin/jobs`、`/api/admin/audit` | 全局任务分页 / 最近 100 条记录 |

设置唯一提交格式为 `{policies?, limits?, integrations?}`。秘密整块加密保存；
GET 只返回已配置状态。PATCH 缺省保留，显式 `null` 或空字符串清除；
浏览器不得保存集成密钥。普通 Key 仅使用管理员已配置集成，
不提交任意短信平台配置、Sub2API 目标或服务器代理。

HTTP JSON 正文按原始字节限制为 1,000,000 bytes，合并后整体进行 UTF-8 解码，避免多字节字符被网络分块拆开；数组、标量及 `null` 根类型在合同层返回 400。

## Session Studio 兼容合同

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/api/v1/studio/capabilities` | 报告配置能力，不返回密钥 |
| POST | `/api/v1/token/refresh` | 按 provider 刷新 OAuth，失败保留前端原记录 |
| POST | `/api/v1/mfa/lookup` | 单邮箱，优先本机密钥，其次配置上游 |
| POST | `/api/v1/mfa/codes` | 多邮箱，按邮箱映射结果 |
| POST | `/api/v1/relogin` | `start/resume/cancel` |
| POST | `/api/v1/relogin/probe` | 明确确认后的真实测活，支持取消 |
| POST | `/api/v1/relogin/probe/recovery` | 按客户端释放恢复 ID |

请求保留原 `X-Session-Studio-*` 协调标记，但它们不是身份凭证。
重登与测活的 `X-Session-Studio-Client` 在页面生命周期内复用，
服务端同时绑定工作区与操作代次。

### 重登

开始请求（需要 `authorization` 模块）：

```json
{
  "action": "start",
  "email": "demo@example.test",
  "auth_mode": "password_2fa",
  "password": "PASSWORD",
  "mfa_secret": "BASE32",
  "mfa_code": "123456",
  "inbox_url": "https://HOST/inbox",
  "account_id": "ACCOUNT_ID"
}
```

按模式 `password/password_2fa/password_mfa/email_otp` 裁剪字段。本机按邮箱加锁；同邮箱已有活动任务时返回冲突；已完成任务重新登录会复用原任务记录。

五页重登保持参考页面的自动识别、密码与 MFA、邮箱码入口；仅密码登录可以在高级面板批量添加 `邮箱----密码`，或创建邮箱任务后手动提交密码。后端更广的模式集合与高级面板共用底层任务服务，不要求五页重复所有配置表单。

进度为 NDJSON：

```jsonl
{"type":"progress","status":"queued","position":1,"waiting_seconds":0}
{"type":"progress","status":"running","position":1,"waiting_seconds":0}
{"type":"result","payload":{"status":"completed","job_id":"JOB_ID","credential":{"access_token":"AT","refresh_token":"RT","id_token":"ID"}}}
```

仅输出一个最终 `result`。成功凭据来自协议进程本次运行实际导出的文件；AT、RT、ID Token 必须为非空字符串。输出邮箱、JWT 内邮箱和账号 ID 必须内部一致，指定 `account_id` 时结果必须包含并匹配它。这里检查内部身份一致性，不执行 JWT 签名验证。

每个逻辑操作分配稳定 `operationId`，排队到运行保持不变；子进程每次启动分配 `runId`。
挑战绑定工作区、客户端与 `operationId`，旧挑战的过期清理或取消不会影响同邮箱的新操作。

需要验证码时：

```json
{
  "status": "challenge_required",
  "job_id": "JOB_ID",
  "challenge": {
    "id": "RANDOM_ID",
    "type": "email_otp",
    "reason": "oauth_required",
    "expires_in": 600,
    "attempts_left": 3
  }
}
```

`email_otp/phone_number/phone_otp` 保持同一 challenge ID 并绑定客户端，续传调用邮箱锁内的 `submitJobInputLocked`。SMS/WhatsApp 将号码与通道传给协议进程；原控制台未指定通道时保持 SMS。未知类型返回 400；任务终态后的取消返回 409。

输入规则集中在 `shared/auth-contract.mjs`：邮箱码 6 位、手机码 4–8 位、手机号为 `+` 后 7–15 位数字、登录 TOTP Secret 为规范化后的 8–512 位 Base32。前端、兼容层和原控制台使用同一边界。

响应连接中断会取消仍在处理的兼容任务。已返回的 challenge 等待续传；过期后终止等待中的任务。

### 网络能力

- OpenAI 刷新采用现有 toSub2 的默认 token URL 与 client ID。
- Anthropic token URL 由服务端配置，client ID 由服务端或输入提供。页面读取 capabilities，缺少 endpoint 时禁用 Anthropic 刷新。
- MFA 仅查询当前工作区已保存的密钥，不跨 Key 或回退到管理员凭据；
  其次使用已配置上游。上游结果按邮箱映射，缺项、`found:false`、
  短码或混合字母码均不显示成有效验证码。返回字段使用白名单，剔除上游密钥和密码。
- OAuth 标准字符串错误（如 `invalid_grant`）与对象错误都映射到页面；SSE 多行及 NDJSON 事件保留完整顺序。
- 测活读取真实响应文本；非认证错误显示失败。仅认证失效允许一次补充资料、重登、复测。
- 网络超时与 AbortSignal 覆盖响应体读取，响应体限制为 2 MB。
- recovery 使用本机随机 ID 绑定客户端，默认有效期 60 分钟；释放时映射回上游自己的 ID。

### 授权结果的发布

协议进程只写本次运行的临时文件。退出码为 0 后，服务端重新读取并校验 JSON、账号和完整 OAuth，再将同目录临时文件替换为正式结果。重登复用旧内容时还检查内容指纹，避免旧文件被误认作本次成功。

缺失、截断、错误身份或未更新的结果会使本次操作失败，并保留上次有效正式文件。下载、批量导出和上传前再次校验文件格式及身份。自动邮箱、短信输入和手工输入统一使用邮箱锁。

## 原控制台保留能力

`/api/jobs/*` 保留业务操作，但全部绑定当前工作区并按模块授权。
短信、邮件、Sub2API 的全局秘密配置统一存入管理端，不保留旧配置端点。
全局巡检只处理 `admin:admin` 工作区；Key 可手动上传自有结果。
高级对话框按需加载 React 组件，支持键盘关闭和返回焦点。

2FA 与密码操作的新秘密只通过
`GET /api/jobs/:id/account-setup-result` 返回，要求自有任务和
`account_setup` 权限，并绑定当前操作代次；列表、日志与普通配置不含这些秘密。

原控制台“转格式”的数据流：

```text
所选 job IDs → loadCompletedCredentials → 每 200 个 ID 下载一组
→ 合并账号及代理定义 → workspace.importCredentials(payload)
→ 凭据域解析 → 更新共享账号集并导航到格式转换
```

导入全部时按需调用 `POST /api/jobs/selection {cursor,emails?}`，
每页最多 200 条，不把当前页 `jobs` 当成全部数据。普通列表每页 20 条，
不会附带全量 selection 或读取加密任务快照。

下载合并、批量命令及上传共用 `web/src/lib/job-batches.mjs` 的 200 条分片规则。命令和上传先筛选符合条件的任务再分片，避免无资格的前一批阻断后续任务。单行上传只更新该行的选择；失败、跳过或缺少逐账号结果的上传批次保留选择，方便核对和重试。删除后续批次失败时只移除已经确认完成的批次。

## 数据所有权

- 页面账号、在线 MFA 结果、常用邮箱和 MFA 账户保存在页面内存。
- 页面挂载时清理旧 MFA localStorage 键，不持久化页面密钥。
- 访问 Key、管理员密码和集成秘密不写浏览器持久存储。
- PostgreSQL 是身份、Key、会话、配置、任务元数据和工作区凭据的唯一状态源。
  密码、TOTP、任务敏感快照、代理及集成配置使用 AES-256-GCM；
  主密钥由独立 Secret 文件提供，不写数据库、不继承给协议进程。
- OAuth 结果与登录检查点位于新副本私有目录，默认端口 4400；
  数据库持有登记与归属，不扫描未知目录自动恢复任务。
- DPAPI/Keychain 仅用于显式旧资料迁移，不作为日常存储。
- 页面清空不删除本机已保存任务；删除任务沿用原确认交互。
- 本项目不把业务请求发给 Session Studio 原站。

## 验证边界

单元测试使用虚构凭据与 mock fetch。集成测试启动真实本地 Node/Vite 服务，使用仓库协议 mock，不执行真实登录、短信购买或模型额度消耗。

浏览器验收用本地参考快照运行原页面，逐页比较几何尺寸、计算样式及交互。真实外部服务与自配上游需要实际环境验证。

生产集成验收独立执行 `npm run build` 后的 `npm run test:production`，
覆盖真实服务入口、公开静态页面、Cookie/CSRF 与旧 token 拒绝。
`npm run verify` 串联完整门禁；真实 PostgreSQL 专项需显式配置专用测试数据库。
本轮实际结果以 [实施记录](IMPLEMENTATION_STATUS_20261206.md) 为准。
