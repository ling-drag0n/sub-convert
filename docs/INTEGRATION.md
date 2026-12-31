# Sub Convert 前后端集成

## Web 与 OAuth 授权目标

授权目标独立于密码、邮箱和 MFA 登录方式：

- 控制台 `/api/jobs`、`/api/jobs/batch` 使用 `authorizationMode`。
- Studio `/api/v1/relogin` 使用 `authorization_mode`。
- 取值 `oauth | web`，新任务缺省 `oauth`；已有任务不声明时沿用原模式。
- OAuth 继续输出完整三项凭据。Web 在同一登录会话完成 ChatGPT callback 后
  请求 `/api/auth/session`，保存完整响应后结束，不请求 Codex OAuth。

Web 原始结果包：

```json
{
  "type": "chatgpt-web-session",
  "version": 1,
  "authorization_mode": "web",
  "generated_at": "ISO_TIMESTAMP",
  "session": { "accessToken": "WEB_AT", "user": {}, "account": {} },
  "cookies": [],
  "credentials": { "type": "web_session", "platform": "openai", "access_token": "WEB_AT" },
  "web": {},
  "workspaces": []
}
```

`session` 保留上游原始 JSON 的全部字段，不按示例裁剪；`cookies` 保留完整
CookieJar（含作用域与分片）。凭据校验使用真实响应身份，不以请求中的邮箱或
空间 ID 冒充远端证据。下载/发布采用原子版本路径，失败不覆盖原有效结果。
Web 结果不走 RT 刷新、Sub2API OAuth 上传和号池自动 OAuth 修复。

验证中止时，日志使用 `[verification-stopped:错误码]`，有响应状态时附上 HTTP 状态码。
认证入口即使先返回 `/email-verification`，也会在同一 Auth Session 中先执行
`authorize/continue → password → MFA`；只有明确的边缘挑战响应才会停止本轮。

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
- 生产静态服务支持 GET/HEAD、SPA 回退、版本资源缓存、路径和真实文件位置检查。用户页的代理输入复用 React 组件；高级控制台 JS/CSS 在打开面板后按需加载。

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
| POST | `/api/auth/session/renew` | 按真实操作续期管理员或 Key 会话，返回 `{expiresAt}` 并刷新原 HttpOnly Cookie |
| POST | `/api/auth/guest-session` | 公开后端功能的隔离访客会话 |
| POST / DELETE | `/api/admin/session` | 管理员登录 / 退出 |
| GET / POST | `/api/admin/keys` | Key 列表 / 创建 |
| PATCH | `/api/admin/keys/:id` | 名称、模块、有效期、启停与并发 |
| DELETE | `/api/admin/keys/:id` | 删除 Key 及对应工作区 |
| POST | `/api/admin/keys/:id/rotate`、`/revoke` | 轮换 / 撤销 |
| GET / PATCH | `/api/admin/settings` | 脱敏配置 / 更新 |
| GET | `/api/admin/jobs` | 全局任务多条件筛选与分页 |
| POST | `/api/admin/jobs/bulk` | 对显式选中的任务逐项执行管理操作 |
| GET | `/api/admin/audit` | 管理记录按操作类型、时间范围筛选与分页 |

管理端和工作台共用续期逻辑。管理员会话的闲置期限为 3 天，访问 Key 会话为 7 天。
在可见页面点击、输入或滚动时，浏览器携带同源 Cookie 和 CSRF 发起续期，每个页面每分钟最多成功续期一次。
后台轮询、页面加载和空挂不续期。访客会话固定为 24 小时，不参与续期。
`identity.expiresAt` 表示会话到期时间，`identity.keyExpiresAt` 表示管理员给 Key 设置的截止时间，空值表示未限制。
Key 会话不超过该截止时间。更新后，现有有效会话在下次操作成功触发续期时采用新时长。
已过期的会话需重新登录；已退出、禁用、撤销或轮换的会话不会恢复。

管理员设置提交格式为 `{policies?, limits?, integrations?, fingerprint?}`。秘密整块加密保存；
GET 只返回已配置状态。PATCH 缺省保留，显式 `null` 或空字符串清除；
此接口始终只允许管理员访问。Key 控制模块权限，不具有全局设置写权限。
后台邮件、短信、Sub2API 配置是管理员私人配置，不因开放模块而共享给 Key 或访客；
授权代理池仍按独立的共享规则使用。

### 全局任务与审计查询

`GET /api/admin/jobs` 支持以下查询参数，全部筛选在数据库执行：

- `page`：正整数；超过末页时返回实际末页。
- `pageSize`：`20 / 50 / 100`，默认 `20`。
- `search`：邮箱字面子串，不将 `%`、`_` 解释为通配符。
- `email`：完整邮箱精确匹配；可与其他条件同时使用。
- `status`：`active / queued / completed / failed / canceled / reauth_required / resume_available`。
  `active` 包括执行和等待验证阶段，不包含排队或终态任务。
- `scopeType`：`admin / key / guest`；`scope` 可指定确切工作区。
  这些是管理员查询条件，不是普通用户切换身份的入口。
- `createdFrom / createdTo`：创建时间的 ISO 时间范围，左闭右开。
  页面日期控件会将所选结束日期转成次日零点，包含结束当天。

列表响应继续为 `{jobs, pagination, filter, stats}`，只返回当前页公共摘要；
不会加载全部日志和凭据。页数据按 `updated_at DESC, id DESC` 稳定排序，
统计查询与页投影分离，使用 `002_admin_queries.sql` 新增的全局排序、状态索引。
这仍是实时列表；其他请求新增、更新或删除任务后，下次刷新会重新计算页码和数量。

批量管理只接受显式 ID，不接受“所有筛选结果”这种动态删除范围：

```json
{
  "action": "clear-logs",
  "ids": ["TARGET"]
}
```

`action` 为 `cancel / retry / relogin / clear-logs / delete`，一次最多 500 个 ID。
沿用单任务的权限、邮箱锁和队列，最多并发处理 4 项；每项独立执行，不是整批事务。
有效批量请求返回 HTTP 200，正文包含
`{action, succeeded, failed, results: [{id, ok, status?, error?}]}`；
前端仅移除已成功的选择，保留并列出失败项，避免将部分成功误报为全部成功。
授权结果批量下载复用 `/api/jobs/download-batch`。

管理记录接口支持 `page / pageSize / action / from / to`；
`action` 精确匹配，时间同样为左闭右开。返回
`{entries, pagination: {page, pageSize, total, totalPages}}`，不再只取最近 100 条。
审计保留追加式记录，不提供篡改历史的编辑操作。

数据库升级时先执行 `npm run db:migrate`，再重启服务；
PostgreSQL 和 SQLite 均通过各自的 `002` 迁移补齐索引，不改变任务与凭据格式。

### 个人集成与后台默认

高级面板的邮件、短信、Sub2API 配置和授权代理池保存在浏览器，按身份工作区隔离。
填写前先建立稳定的 guest/Key/管理员工作区，不将匿名配置搬迁到其他身份；
访客初始化等待正在进行的登录或退出完成，避免并发响应覆盖会话 Cookie。
访客进入授权页后才初始化该会话；纯本地工具和直接登录 Key 不创建多余的 guest 工作区。
执行请求仅携带相关模块的选择。管理员省略选择时使用自己的后台默认；
Key/访客省略选择时仅使用空的个人配置，不读取后台配置：

```json
{
  "integrations": {
    "mail": {
      "source": "personal",
      "config": {
        "method": "POST",
        "url": "https://HOST/inbox",
        "headers": { "Authorization": "Bearer TOKEN" }
      }
    }
  }
}
```

- `source` 为 `default` 或 `personal`；`default` 仅允许管理员工作区使用，也不接受请求中的配置覆盖。
- Key/访客显式提交 `default` 返回 `403 private_integration_forbidden`；前端只展示个人配置，
  清除后保持个人空态。`bootstrap` 不向非管理员返回后台邮件、短信和 Sub2API 的已配置状态或供应商选择。
- 个人来源必须提供自己的完整配置，不与后台 URL、请求头或密钥混合。
- 未配置邮件 API 不影响手动邮箱验证码、密码登录或用户自带的单账号收码 URL；
  短信取号与 Sub2API 上传缺少个人配置时明确提示，不借用管理员账号。
- 任务创建、批量导入、重新登录与 Studio `start` 接收 `integrations.mail`。
  任务持有加密的 `mailIntegration` 快照；恢复检查点沿用原值，新授权可显式选择新配置。
- 任务执行、邮件轮询和短信客户端创建继续校验所属工作区；旧 Key/访客任务保留的
  管理员默认邮件快照也不会被恢复执行，需填写个人配置后重新授权，不静默迁移或混用。
- `integrations.sms.config` 为 `{providerId, config}`；
  短信选项查询与 `sms-number` 根据 `sms` 模块准入，不要求管理员身份。
- `integrations.sub2api.config` 为 `{baseUrl, adminApiKey, groupIds, ...}`；
  号池/代理选项与上传根据 `sub2api_upload` 模块准入，上传仍检查任务工作区归属。
- Sub2API 后台巡检保持管理员专属，只使用后台配置，与个人上传目标独立。
- 个人 GET 邮件未设统一 URL 时，可向账号收码 URL 附带自己的请求头；
  后台请求头仅发往管理员固定地址。个人邮件、Sub2API 和自定义短信地址均进行公网及 DNS 绑定校验。
- 代理仍通过 `proxyUrl`（Studio 为 `proxy_url`）提交；
  留空仅使用已启用且非空的后台默认池，缺少代理时拒绝创建授权环境。

HTTP JSON 正文按原始字节限制为 1,000,000 bytes，合并后整体进行 UTF-8 解码，避免多字节字符被网络分块拆开；数组、标量及 `null` 根类型在合同层返回 400。

### Sub2API 上传接口与管理密钥

上传按本地 `sub2api-czc-v2026.11.23.2` 的受限管理密钥合同对接：

```http
POST /api/v1/admin/accounts/import/codex-session
x-api-key: TOKEN
Idempotency-Key: tosub2-upload-UUID
```

正文使用 `contents` 数组，每项是一份包含 OAuth token 与账号身份的 session JSON 字符串；
不是原始下载文件的 `accounts` 容器。请求显式带 `group_ids` 和 `update_existing: true`。
仅发送该接口支持的账号并发、负载因子、优先级、代理、模型映射和指纹模式；
不透传导出文件中的 `rate_multiplier`、`proxy_key` 和任意 `extra`。
负载因子留空使用远端默认值，填写范围为 `1–10000`。

该版本的受限 Key 没有登记 `POST /accounts/batch`；即使全选权限也会返回
“管理密钥未获此操作权限”。工作台不回退旧批量接口，也不要求放宽 Key 的资源范围。

在 Sub2API 管理密钥的资源规则中选择 `openai / oauth` 和目标分组：

- `accounts.create`：创建账户。
- `accounts.credentials`：写入凭证。
- `accounts.schedule`：账号并发、优先级等调度配置。
- `accounts.network`：上传的 Codex 指纹模式及可选代理。
- `accounts.groups`：导入匹配已有账号时更新目标分组。
- 填写模型白名单时，再选 `accounts.models.write`。
- 页面刷新号池需要 `groups.models.read`；同时勾选全站 `proxies.read` 才能查询代理候选。
  不需要经营报表、用户余额、订单或支付权限。

工作台按当前会话的工作区解析所选任务。管理员的全局查看权限不延伸到跨工作区上传。
每个任务文件必须只含一个账号，邮箱与已发布空间须匹配。单份下载与合并下载复用同一份归属校验。
工作台在读取第一个文件前记录本批所有结果的版本。读取完成后，按当前工作区一次查询数据库，
核对已发布版本、文件路径、邮箱和空间，同时检查内存中的任务状态。发现任务被删除、结果已替换
或文件归属不符时，工作台返回 HTTP 409，整批不向远端发送请求。

服务地址按协议、主机、端口和部署路径区分。地址不能携带账号密码、查询参数或片段。
更换部署后，管理员需重新输入管理密钥或明确清除它，旧号池、代理与巡检开关不会自动沿用。
个人配置保存在当前浏览器，切换目标清除草稿中的密钥和资源选择，更换密钥也会清除选择。
取消编辑不会改动原配置。

`POST /api/sub2api/options` 分别读取号池和代理。只有一项失败时，保留成功的列表，
错误显示在 `errors.groups` 或 `errors.proxies`。两项都失败时，接口返回失败信息。
列表中未返回的已选 ID 仍然可见，可以手动移除。

远端 HTTP 403 “管理密钥未获此操作权限”来自参考版的 `admin_auth.go:260`。
列表读取和导入是不同请求。导入时的逐条校验发生在进入处理器之后，可能在 HTTP 200
中返回失败。参考版 `account_codex_import.go:693–699` 在特定条件下会补充订阅字段，
而 `custom_admin_key_codex_import.go:40–64` 的受限字段检查未覆盖这两个字段。
这是源码检查发现的潜在冲突，不能仅凭一条 403 认定已触发它。

远端成功包装为 `{code: 0, data: {total, created, updated, skipped, failed, items}}`。
前后端共用 `shared/sub2api-receipt.mjs`，核对索引、动作、成功项 ID 和各项数量。
工作台根据远端索引填入本地 `result.items[].jobId`。页面只取消勾选已确认新建或更新的任务，
保留失败、跳过和未确认的任务。`skipped` 仅表示本地未完成任务，`result.skipped` 表示上游跳过。
断网、超时或回执异常时，页面分别显示已确认、结果未确认及尚未提交的数量。
结果未确认时先核对远端记录，工作台不会自动重发。

管理员默认配置下，远端写入成功但本地巡检绑定未确认时，接口保留导入结果，
并在 `result.warnings` 中以 `source: "binding"` 和 `index` 标明本地警告及对应条目。
页面分别展示首条本地绑定警告和首条上游提醒。此时只需核对巡检绑定，不要重复提交已确认项。
个人配置不写入巡检绑定。

### Sub2API 后台巡检与指定账号修复

界面中的启用开关统一位于 `/admin` 的 Sub2API 设置。后台只使用管理员默认配置，
每 5 分钟读取 `platform=openai&type=oauth&status=error`，不是对所有账号主动测活。
关闭浏览器不影响巡检；停止工作台服务后停止。首次扫描等待一个周期，也可手动立即巡检。
个人配置只用于查询和上传，不提供后台巡检开关。

管理员设置是目标配置的唯一来源；巡检运行状态与目标配置分开确认。
切换配置时先暂停定时器并取消旧轮，等旧轮收尾和新状态持久化成功后才启用新轮。
若设置已保存但运行配置应用失败，设置接口返回 HTTP 503、`settings_apply_failed`，
巡检实际保持暂停，状态接口提供失败原因；修复存储问题后重新保存同一配置即可恢复。
关闭巡检时也先停运行侧，状态写入失败不会继续使用旧配置请求上游。
若启动时仅巡检状态写入失败，管理入口仍可访问，巡检保持暂停并展示原因；
数据库整体不可用时仍遵循服务就绪检查与既有停机流程。
前端状态轮询失败会标明“上次状态，仅供参考”并隐藏立即巡检操作；
下一次成功读取后自动清除请求错误，服务器记录的巡检失败原因仍单独展示。

默认配置上传成功后，工作台将远端 `account_id` 与本地任务、空间、用户身份绑定，
保存在现有加密任务快照中，不保存个人集成配置或额外 Token 副本。
巡检只处理 `admin:admin` 工作区的绑定；未绑定的远端记录只提示，不按邮箱猜测覆盖。
旧记录需要在管理员工作区通过后台默认配置重新上传一次建立绑定。
同邮箱多个空间按绑定分别处理，每轮只为一个空间授权，其他空间留待下一轮。
上游直接回调、未提供空间列表时，保留已验证 Token 中的当前空间作为有效选项。
本地任务按不可变 ID 每批扫描 200 条，巡检回写及并发任务更新时间不会造成分页漂移。

除上传权限外，启用巡检还需要目标资源范围内的以下权限：

- `accounts.read`：分页读取异常账号及指定账号详情。
- `accounts.credentials`：按远端账号 ID 写入 OAuth 三项 Token。
- `accounts.refresh`：让 Sub2API 刷新 Token 并更新 OAuth 到期元数据。
- `accounts.recover`：清除账号异常状态。
- `accounts.status`：恢复账号调度；不是 `accounts.schedule`。

```text
异常账号 ID → 本地任务/空间绑定 → 全自动重新授权
  → PUT /accounts/:id              仅 access_token/refresh_token/id_token
  → POST /accounts/:id/refresh     由远端持久化刷新结果及凭证有效期
  → POST /accounts/:id/clear-error
  → POST /accounts/:id/schedulable  清理成功后才恢复调度
```

受限 PUT 不提交 `extra`、`email`、`client_id`、空间身份、模型映射或 `expires_at`，
远端原有分组、代理、模型映射和 Codex 指纹配置保持不变。
`credentials.expires_at` 是 OAuth 有效期，顶层 `expires_at` 是管理员设置的账号生命周期，
两者不互相替代。远端刷新可能旋转 Refresh Token。

每个目标保存当前阶段，下一步只在前一步已确认且阶段落库后执行。
清错或调度失败会从失败阶段继续，不重新登录，也不把旧本地 Refresh Token 再写回。
服务重启仅接纳当前修复操作生成的新结果；中断授权保留的旧文件不参与自动回写。
配置关闭、Key/地址/号池等变化会中止旧轮请求，并使旧授权回调失效。
同一后端已接收 Token 的剩余刷新、清错或调度阶段，由新一轮按当前 Key、号池和绑定重新验权后续传；
旧配置下尚未提交的 Token 不接管、不重放。这样清错后已变为 active 的账号也不会遗留待调度步骤。
正常重启且配置未变可继续已保存的阶段。短信订单属于进程内运行态：正常关闭时先释放，
异常重启时直接丢弃本地订单状态，不建立待人工处理队列，也不继续轮询；下一轮授权重新取号。
已发送的其他远端请求仍可能已经生效，对未确认阶段的重试使用远端当前凭据，
不承诺跨系统恰好一次执行。

## Session Studio 兼容合同

### 机器调用重登

no2api 等后台调度器可以直接复用同一条重登合同，不需要维护另一套
`submit/status/result/cancel` 接口：

```http
POST /api/v1/relogin
X-Authorization-Service-Key: TOKEN
X-Session-Studio-Client: MACHINE_CLIENT_ID
Content-Type: application/json
```

请求体仍使用下方的 `action: "start"` 格式；`X-Session-Studio-Client` 使用
16–128 位字母、数字、`_` 或 `-` 的稳定值。机器 Key 只对这条重登路由生效，
服务端按 Key 的 `authorization` 模块权限和工作区隔离任务；无效 Key 返回 `401`，
不会回退到浏览器会话，也不触发 CSRF 检查。已有同一工作区邮箱任务正在运行时，
沿用任务服务的邮箱锁并返回冲突；已有终态任务则按现有规则重新登录。

响应保持 `application/x-ndjson`，包含排队/运行进度和一个最终 `result`。调用方应
等待最终结果后再读取 `credential` 中完整的 `access_token`、`refresh_token`、
`id_token`。连接中断会取消这次仍在处理的重登任务；调用方遇到网络结果未知时
不要盲目重复提交，应先按自身调度策略转人工处理。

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

高级授权任务表默认通过 `GET /api/jobs?page=1` 按更新时间倒序读取。
`POST /api/jobs/query` 接受 `{page, emails?, search?, sortBy?, sortDir?}`。
`search` 按邮箱字面子串匹配，可与完整邮箱名单 `emails` 取交集。
`sortBy` 支持 `email`、`status`、`prompt`、`createdAt`、`lastOperationAt`，
`sortDir` 为 `asc` 或 `desc`。数据库先按当前工作区筛选、排序，再分页，同值按任务 ID 倒序。
切换排序保留跨页选择，改变筛选范围则清除选择并回到第一页。

以下错误会结束本次任务并暂停该任务的自动授权，请在官方登录页查看验证提示：

- `security_challenge_required`：需要浏览器安全验证。
- `security_verification_incomplete`：安全校验结果不完整。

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

下载合并、批量命令及上传共用 `web/src/lib/job-batches.mjs` 的 200 条分片规则。命令和上传先筛选符合条件的任务再分片。单行上传只更新该行的选择，批量上传逐项取消已确认成功的勾选。缺少有效回执的分片保留选择。删除后续批次失败时只移除已经确认完成的批次。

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
