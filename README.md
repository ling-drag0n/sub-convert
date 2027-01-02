# Sub Convert

基于 **toSub2 v1.7.1** 的本地凭据与授权工作台。依据用户提供的 `Session Studio.html`、配套资源和站点抓取快照保留五页交互及原样式；业务源码已拆为独立维护的模块，通过本机接口连接 toSub2。

当前管理端架构见 [架构说明](docs/ARCHITECTURE_ADMIN_20261206.md)，
双数据库与结果发布架构见 [存储与运行说明](docs/STORAGE.md)，
本次 Git 基线复核见 [提交前验收记录](docs/PRECOMMIT_REVIEW_20261206.md)。
参考站来源与差异见 [Session Studio 解剖与融合记录](docs/SESSION_STUDIO_ANALYSIS.md)；
2026-12-05 的重构报告是管理端加入之前的历史基线。

## 启动

需要 Node.js 22.23.2+、Python 3.9+。本地可直接使用 SQLite，不需要 Docker。

```powershell
git clone https://github.com/ling-drag0n/sub-convert.git
cd sub-convert
npm ci
python -m pip install -r requirements.txt
$env:DATABASE_DRIVER = "sqlite"
$env:SQLITE_PATH = "$PWD\data\sub-convert.sqlite"
$env:SUB_CONVERT_MASTER_KEY_FILE = "$PWD\secrets\master-key"
npm run secrets:init
npm run db:migrate
# 密码由标准输入传入，不写入源码或命令行参数
"设置一个至少12字符的管理员密码" | npm run admin:init -- --username admin --password-stdin
npm run dev
```

工作台打开 `http://127.0.0.1:4400`，管理端打开 `http://127.0.0.1:4400/admin`。
上述环境变量仅对当前终端生效；后续可写入本地 `.env`，该文件不纳入版本控制。
完整部署、备份与旧数据导入见 [管理端部署指南](docs/ADMIN_DEPLOYMENT.md)。
SQLite 持久配置模板是 `.env.sqlite.example`；PostgreSQL 模板是 `.env.example`。

写入密集部署可选择 PostgreSQL，后续初始化命令相同：

```powershell
docker compose -f compose.dev.yaml up -d
$env:DATABASE_DRIVER = "postgres"
$env:DATABASE_URL = "postgresql://sub_convert:sub_convert_dev_only@127.0.0.1:55439/sub_convert_dev"
npm run db:migrate
```

数据库在启动时选定；切换配置不会自动搬迁另一数据库中的数据。

其他端口：

```powershell
npm run dev -- --port 4401
```

`npm start` 以生产模式启动完整的本地前后端，直接服务 `web/dist/` 静态产物。
首次启动或前端有改动时先执行 `npm run build`。开发模式使用 `npm run dev`，
由 Vite 提供热更新。

## 五个工作区

| 工作区 | 已实现 |
| --- | --- |
| 格式转换 | JSON、JSONL、TXT、文件/文件夹/剪贴板导入、搜索/状态筛选、多选、刷新选中、脱敏预览、合并下载、逐账号 ZIP |
| 拆分 / 组合 | 共享当前账号及选择集，按每份数量/文件份数均衡拆分，12 种输出格式、文件名前缀、准确范围、单份下载、ZIP |
| 邮箱 Token | 当前账号或文件/文件夹输入，分别导出 RT/AT，每条为 `email---rt/at---token`，含统计与预览打码 |
| 失效重登 | 自动识别、密码/MFA/邮箱验证码模式，顺序/并发任务，NDJSON 进度、邮箱/手机续传、停止、测活、12 格式结果下载 |
| 2FA / MFA | 本地 TOTP、文本/文件输入、在线邮箱查询、本页常用邮箱、页面账户新增/编辑/删除、JSON 导入导出 |

“失效重登”右上角的 **高级授权与集成** 保留原 toSub2 控制台：短信平台、邮件 API、代理、日志、2FA 设置、密码添加、Sub2API 上传及巡检。完成结果可以导回格式转换。

页面账号、MFA 密钥及常用邮箱驻留当前页面内存。刷新页面会清空这些数据；
后台任务、Key、配置和按工作区加密的凭据保留在所选数据库。

### 授权结果类型

- **完整 OAuth（默认）**：完成 Web 登录后继续 Codex OAuth，保留现有
  AT、RT、ID Token 输出与刷新流程。
- **Web 会话**：完成 ChatGPT Web 回调后，仅请求 `/api/auth/session`。
  下载的 `chatgpt-web-session` JSON 完整保留原始 `session` 响应、
  本轮 `cookies`、登录元数据和真实 AT/邮箱/空间身份；不再进入 Codex OAuth。
  Web 会话没有补造的 RT 或 ID Token，不走 OAuth 刷新与 OAuth 导入上传。
- 两套页面的授权方式与密码、邮箱验证码、MFA 登录方式独立选择；
  新任务缺省 OAuth；已有任务不声明授权方式时沿用原模式。
- 遇到明确的安全验证页时，停止当前进程并自动清理旧环境，重新生成 SID、轮换指纹后重试；
  `security_verification_incomplete` 仍停止本轮，提示到官方登录页完成验证。

CLI 示例：

```powershell
node src/protocol-login.mjs --email USER_EMAIL --authorization-mode web --out tmp/web-session.json
```

Web 结果中的 `session` 是服务端原始 JSON，不删减未知或嵌套字段。
原始下载保留完整结果；任务列表和日志不返回 Session、Cookie 或 AT。

### 登录身份验证顺序

- 自动识别到密码时优先密码路线；同时提供的收件箱保留为备用，不覆盖密码和 2FA。
- 有密码时不仅请求 `connection=password`，还会实际提交 `password/verify`；初始落到邮箱页时先在原事务调用 `authorize/continue` 标识账号，不依赖 HTML 中的密码链接。已经签发登录回调时不重放凭据。
- 密码尝试后，有 TOTP 密钥则优先读取当前响应、认证 Cookie 中的真实因子；缺失时只同步一次 `client_auth_session_dump`。有因子就执行 challenge 与验证码验证，没有因子才继续上游邮箱步骤。
- 只有明确的认证路由不可用才回到已知上游步骤。密码或验证码错误需要人工更正，不作为路由不可用处理；必需 MFA 缺因子或认证会话同步异常时明确报错，不跳过验证。
- 普通网络错误、上游 5xx、429 和安全校验不触发认证方式切换，也不自动重放密码。
- 同一登录流程切换验证方式仍使用原 Session、Cookie 和浏览器环境；有效 checkpoint 与刷新令牌继续使用原来的恢复流程。
- 显式选择「邮箱验证码」时保持邮箱路线，不发送输入中的密码和 TOTP 密钥。

本地验证：`npm run test:auth-preference`，覆盖混合输入、请求传递、同一任务续传及 48 个本地协议场景；断言实际密码/MFA/邮箱请求顺序和请求中的 Session、设备 ID，不使用真实账号。

### 十二种输出格式

sub2api、Claude Code、Claude Session、Anthropic API、CPA、Cockpit、9router、Codex、AxonHub、Codex-Manager、Session、通用凭据。

- 输出字段、平台兼容规则、单对象/数组、拆分与默认值依据参考合同，转换时保留账号关联的代理及显式 `0/false` 配置。
- `portable` 使用 `session-studio-credentials` 包装；Session 保留 `user/account/accessToken` 层级。
- 部分旧格式保留参考合同中的 `.synthetic` 身份元数据，并显式标记；它不是服务端签发的有效 ID Token。CPA 标记 `id_token_synthetic`，AxonHub 缺失 RT 标记占位符。完整 OAuth 仍通过本机授权获取。
- 状态和有效期来自输入/JWT；测活由独立的明确确认操作触发。

## 前后端联动

```text
账号资料
    → 失效重登：识别资料、选择模式、确认运行
    → toSub2 本地队列、验证码交互、OAuth 授权
    → 下载结果，或从高级授权面板「转格式」
    → 格式转换 / 拆分组合 / 邮箱 Token
    → JSON、TXT 或 ZIP
```

- “失效重登”右上角打开“高级授权与集成”；面板的“导入本机授权结果”读取全部分页的可下载任务。
- 在任务表上方按邮箱或域名快速筛选。点击账号、状态、当前操作、开始时间或最近操作时间，依次切换升序、降序和默认顺序。
- 高级面板中单任务“转格式”只读取对应任务；批量操作只读取所选任务。
- 结果通过显式 `workspace.importCredentials()` 导入转换页，与拆分、邮箱 Token 共享当前账号集。
- 五页工作台使用本站 `/api/v1/*` 合同接口，高级控制台使用 `/api/jobs/*`；两者共享同一任务队列和鉴权客户端。
- 浏览器以 HttpOnly Cookie 维持会话，写请求使用 CSRF；启动类操作不自动重放。
- 管理员和访问 Key 会话随操作续期，闲置期限分别为 3 天和 7 天；Key 会话不超过管理员设置的截止时间。后台轮询和空挂不续期，访客会话固定为 24 小时。
- 更新后，仍有效的管理员和 Key 会话将在下次操作成功触发续期时采用新时长；已过期的会话需重新登录。
- 所有业务请求指向本机服务，不依赖 Session Studio 原服务端。
- OpenAI 刷新由本机调用 OAuth 接口。测活默认由本机调用 Codex Responses；认证失效可补充资料后重登一次并复测。
- 页面读取后端能力；未配置 Anthropic token endpoint 时禁用对应刷新操作。
- 在线 MFA 只读取当前工作区已保存的密钥；其他邮箱需要配置上游。

## 配置与数据

管理员在 `/admin` 管理自己使用的短信平台、邮件 API、Sub2API 目标，以及共享授权代理池。
Key 只授予模块使用权限，不授予管理员私人服务账号的使用权：

- 管理员可在“高级授权与集成”选择自己的“后台默认”或“本机个人”配置；Key 与访客只配置自己的邮件、短信和 Sub2API。
- 非管理员既不显示后台默认入口，也不接受后台默认来源请求；省略配置不读取管理员密钥。未配置邮件 API 时仍支持账号自带收码 URL 或手动验证码。
- 个人邮件、短信、Sub2API 配置及授权代理池保存到当前浏览器，按访客、Key、管理员工作区隔离；可以清除本机配置。
- 填写前先建立稳定工作区；刷新保留配置，切换 Key 不会带入其他工作区的数据。
- 保存、取消或清除个人配置不修改后台默认；清除后保持个人未配置状态，不回退后台密钥。
- 执行时将必要配置随请求交给后端。邮件配置固定在任务的加密运行快照中，恢复检查点沿用原配置；短信订单只属于当前进程，正常关闭时释放，异常重启后丢弃并在下一轮重新取号，不建立人工清理队列。旧 Key/访客任务如果保留了管理员默认邮件快照，会拒绝继续使用，需填写个人配置后重新授权。
- 授权任务默认使用 5 分钟无进展看门狗（`ONBOARDING_JOB_IDLE_TIMEOUT_MS`，单位毫秒）。邮箱、密码、2FA、手机验证码和其他交互验证阶段连续无有效进展时，会停止后台协议进程与收码轮询并释放并发槽位；排队任务不计时，普通日志、空轮询和重复状态不会延长倒计时。结果保存收尾阶段不自动打断；已有成功结果及已生效的密码、2FA 设置保留，任务可重新授权重试。
- 个人 GET 邮件配置未填写统一 URL 时，请求头用于账号自带收码地址；后台请求头只发往管理员配置的固定地址。
- 全局并发、指纹策略、模块策略和 Sub2API 后台巡检仍由管理员控制；个人 Sub2API 配置仅用于查询和上传。
- 失效重登的“同时执行账号数”默认 5；手动修改后仅记住在当前浏览器，刷新和清空账号资料不会重置。实际执行取期望值与工作区额度的较小值，不提高 Key 或服务端并发权限。
- Sub2API 巡检每 5 分钟扫描异常 OAuth 账号，只修复管理员通过默认配置上传并绑定的账号；多空间分别授权，失败阶段可续传，未绑定记录不按邮箱猜测覆盖。权限与流程见 [集成说明](docs/INTEGRATION.md#sub2api-后台巡检与指定账号修复)。
- 用户自填的邮件、Sub2API、自定义接码地址仅连接公网；固定内网集成在管理端配置。

- 浏览器不持久保存访问 Key 和管理员密码。选择保存的个人集成密钥保存在本机浏览器，不同步到其他设备。
- 任务目录默认 `tmp/chatgpt-onboarding-console/`，可以用 `ONBOARDING_OUTPUT_ROOT` 覆盖。
- 任务元数据只存储在所选 PostgreSQL 或 SQLite；凭据和集成配置使用 AES-256-GCM 加密。
- 应用主密钥来自 `SUB_CONVERT_MASTER_KEY_FILE`，需与数据库及私有任务目录分别备份。
- DPAPI/Keychain 仅供显式旧数据导入，不作为日常存储。
- 全局垃圾桶按钮只清空页面内存，不删除后端任务。
- 删除后端任务沿用原控制台的确认交互。

### 资源感知授权并发

- 管理员的协议并发是上限；启动前采样资源，再按 CPU、内存、PID/线程预算缩减实际槽位。
- Linux 读取当前 cgroup，Windows/非容器环境使用主机 CPU 与可用内存。
- 资源不足保留排队，资源恢复后自动推进；不会为腾出槽位终止现有任务。
- 默认每任务预留 20 个 PID/线程、160 MiB，另留 32 个 PID/线程和 256 MiB。
  这是保守初始预算，按实际进程峰值校准，不代表所有机器的最佳值。
- 生产默认 2 CPU、1536 MiB、256 PID 时，CPU 预算最多提供 4 个协议槽；
  内存或 PID 压力可进一步降低。需要更多并发时，同时调整容器资源和管理员额度。
- `.env.example` 的 `APP_CPU_LIMIT`、`APP_MEMORY_LIMIT`、`APP_PIDS_LIMIT`
  供 Compose 使用；`SUB_CONVERT_PROTOCOL_*` 设置采样与单任务预算。
  启动日志的 `[capacity]` 显示配置上限、有效上限及限制来源。
- Python 探测有超时且异步执行；本地 Python/资源故障不会当成代理失败循环重试。
  worker 超时作废整轮传输，取消、异常退出与关机等待进程树清理。
- 控制面性能审查、优化前后操作计数及分层结论见 [性能审查记录](docs/PERFORMANCE_AUDIT_20261222.md)；运行 `npm run bench:console-hotpaths` 可复测本地热点，不代表真实上游授权吞吐量。
- `[runtime]` 诊断只保留操作、errno、退出信息和文件行号，不输出源码或局部变量。
  明确安全验证页面仍终止当前任务。

验证和本地模拟压测：

```bash
npm run test:protocol-runtime
npm run bench:protocol-queue -- --tasks 1000 --concurrency 32
```

压测只运行本地调度模型，不访问真实账号或上游服务。详细预算公式见
[协议容量说明](docs/PROTOCOL_CAPACITY.md)。

### 授权代理池

在 `/admin` →「授权代理」填写默认代理池，一行一条，并打开「启用后台默认代理池」。它与「Sub2API」是独立配置；Sub2API 的账号代理 ID 仅用于上传后的账号配置。

用户端「失效重登」的授权代理内嵌在账号资料面板，「高级授权与集成」保留独立卡片。两个入口复用相同输入组件、格式解析和状态提示。桌面左栏内容可上下滚动，底部操作保持可见；窄屏使用页面自然滚动。

支持 `http`、`https`、`socks5`、`socks5h`，以及以下简写：

```text
HOST:PORT
HOST:PORT:USER:PASS
USER:PASS@HOST:PORT
http://USER-sid-{sid}:PASS@HOST:PORT
```

- 保存时统一格式并去重，最多 200 条；「整理格式」可先在浏览器预览。
- 单代理全部任务共用；多代理在新建授权环境时均匀轮询，不在每次 HTTP 请求时切换。
- `{sid}` 支持用户名、密码及 URL 编码形式；同一 Attempt 的所有占位符使用同一个 SID。
- 普通网络重试、检查点恢复保持原代理和 SID；整轮环境重建才重新分配并生成新 SID。
- 用户自填代理池优先；留空时，仅使用**已开启且非空**的后台默认代理池。访客、Key、管理员均可自填。
- 后台默认池关闭或为空时，用户必须自填；缺少代理或自填格式错误会拒绝授权，绝不回退本机 IP。
- 后台开关默认关闭；已有代理池需要管理员显式开启。允许开启后暂不填写，此时用户端仍显示必填。
- 开关关闭不会删除已保存的代理池。开关和代理池变更只影响新环境，不会中途切换正在使用的代理/SID。
- 后台配置以密文保存，保存后仅返回“已配置”，不回显凭据。用户端自填代理保存到当前浏览器的对应工作区；失效重登与高级面板共用同一份配置。
- 「测活」实际通过每条代理访问固定 IP 查询接口，最多同时测 3 条；显示出口 IP、延迟或错误。取消、超时及关闭服务都会释放临时连接。
- 测活结果不自动修改池、不影响生产任务的轮询位置。SID 是供应商的会话标识，出口是否不同取决于代理服务商。

### 访问边界

- 页面和纯本地转换、拆分、导出、TOTP 始终公开。
- 后台模块可设为关闭、Key 授权或访客公开；默认需要 Key。
- 一个 Key 对应一个共享工作区，不同 Key、不同访客的任务和凭据隔离。
- 管理员只有一个账号，没有注册、角色、租户或计费。
- Key 可配置模块、有效期、启停和并发；撤销或到期会取消相关后台工作。
- 旧 Basic/Bearer 门禁与 `x-console-token` 已退休。
- 当前采用单应用调度实例，数据库锁阻止同一数据库启动第二个调度器。

### 管理员任务与日志

管理员登录后进入 **运行中心 → 全局任务**：

- 全局任务使用紧凑表格，账号、来源、状态、进度和时间对齐展示；统计并入表格顶部，不再占用右侧摘要栏。详情与日志按需展开，窄屏在表格内滚动，保留筛选、跨页选择和批量操作。
- 点击账号、所属来源、状态、当前进度、创建时间或最近操作表头，依次切换升序、降序和默认的最近更新优先。先对全部匹配任务排序再分页；切换排序回到第一页，保留筛选和已勾选任务，刷新和自动同步延续当前排序。

- 查看所有 Key、访客及管理员工作区的任务，按邮箱片段、状态、来源／Key、
  创建日期组合筛选；筛选与分页均由服务端完成。
- 每页可选 20／50／100 条，支持首页、末页和页码跳转。
- 可勾选当前页并跨页保留选择，最多 500 条；改变筛选条件会清空旧选择，
  避免把其他范围的任务一起操作。
- 新建任务进入管理员工作区；编辑其他人的任务保留原工作区。
- 已停止任务可修改密码、2FA、邮箱收码资料和代理池；留空保持原值，
  显式勾选才清除，保存配置不会自动启动授权。
- 支持取消、重试、重新登录、下载授权结果和删除任务。
- 选中后可批量取消、重试、重新登录、导出、清空日志或删除；
  每项分别反馈结果，成功项取消选择，失败项保留以便处理。
- 管理记录支持按操作类型和日期分页查询历史，不再只显示最近 100 条。
- 展开“详情与日志”查看脱敏服务端日志；活动任务实时刷新，
  支持手动刷新、复制、导出和清空服务端日志。
- 清空日志会持久化，重启后旧日志不恢复；任务继续运行时仍可生成新日志。
  清空不删除任务、凭据或授权结果；删除任务则一并清理这些数据和任务目录。
- 任务配置更新和日志清空仅管理员可执行，并使用现有 Cookie/CSRF；
  普通用户仍只读取自己工作区的任务和日志。

可选服务端环境变量：

| 参数 | 用途 |
| --- | --- |
| `STUDIO_MFA_UPSTREAM_URL` | MFA 上游根路径；自动追加 `/lookup` 或 `/codes` |
| `STUDIO_ANTHROPIC_TOKEN_URL` / `STUDIO_ANTHROPIC_CLIENT_ID` | Claude OAuth 刷新配置；输入中的 `client_id` 可覆盖默认 client |
| `STUDIO_OPENAI_TOKEN_URL` / `STUDIO_OPENAI_CLIENT_ID` | OpenAI OAuth 测试/自托管配置 |
| `STUDIO_PROBE_URL` | 可选兼容测活代理；留空使用本机直连 Codex Responses |
| `STUDIO_PROBE_TIMEOUT_MS` / `STUDIO_REFRESH_TIMEOUT_MS` | 请求与响应体的完整超时 |

原站服务端未包含在网页快照中；这些接口是本项目的本地实现，详见 [接口约定](docs/INTEGRATION.md)。

## 验证

```powershell
# 先安装完整 Chromium（Linux/Windows 浏览器测试都直接启动 Chromium）。
npx playwright install --with-deps chromium
# npm run verify 会先构建前端；这里必须指向专用测试数据库，不能使用生产库。
$env:SUB_CONVERT_TEST_DATABASE_URL = "postgresql://sub_convert:sub_convert_dev_only@127.0.0.1:55439/sub_convert_dev"
npm run verify
npm run test:access
npm run test:database
npm run test:backends
npm run test:sqlite
npm run test:capacity
npm run test:capacity:sqlite
npm run test:proxy
```

完整门禁按顺序执行以下检查，也可以单独运行：

```powershell
npm run check:ci
npm run check:architecture
npm run build
npm run check:bootstrap
npm run test:access
npm run test:database
npm run check:studio
npm run check:refactor
npm run check
npm run test:production
npm run test:ui
npm run reference:verify
```

- `check:architecture`：AST 检查相对依赖、命名导出、循环、领域边界、真实入口可达性和组合入口预算。
- `check:bootstrap`：初始化请求合并、超时、强制重试与独立消费者取消。
- `check:studio`：12 格式、参考业务合同、脱敏/身份保护、RFC 6238、网络响应与取消、真实本地队列及验证码续传、接口分页与 Cookie 会话。
- `check:refactor`：应用创建/启动/关闭、任务执行与持久化、邮件/短信取消、Sub2API、共享账号及页面生命周期。
- `check`：上游后端回归测试，使用本地 mock。
- `check:ci`：校验 CI 先构建再运行依赖生产产物的测试，并检查 Linux/Windows runner 都安装配套 Chromium。
- `test:ui`：真实浏览器与真实本地 Node/Vite 服务，模拟授权协议；覆盖导入、导出、ZIP、拆分、MFA、任务创建/日志/转格式、设置保存/取消及过期响应，以及 320/768/1024/1440 宽度。
- `test:actions`：高级面板 501 条跨页选择、资格筛选、分片下载与失败保留、单行上传选择范围、状态切换、日志顺序轮询及弹窗键盘操作。
- `test:relogin-layout`：6 种视口、亮暗主题下的代理展开/折叠、滚轮与键盘滚动、并发可达和底部操作区，已接入 `test:ui`。
- `test:personal-config`：个人/后台配置整组选择、Key 权限与工作区隔离、加密任务快照、并发邮件与短信配置隔离。
- `test:admin-ui`：真实数据库与生产构建，覆盖登录、秘密保存/清除、
  取消与过期响应、Key 编辑/启停/轮换/撤销、切工作区及四种宽度。
- `test:admin-jobs`：管理员任务 CRUD、跨工作区日志、服务端清空及重启恢复，
  使用隔离测试数据库和真实浏览器；未配置测试 PostgreSQL 时使用临时 SQLite。
- `test:production`：先构建，再启动真实生产服务，验证公开页面、Cookie/CSRF、旧 token 拒绝、静态资源与 SPA 回退。
- `test:database`：真实 PostgreSQL 的工作区隔离、事务竞争、管理员/Key、撤权和重启恢复。
- `test:backends`：相同存储合同分别验证 PostgreSQL 与 SQLite，覆盖事务和审计回滚。
- `test:sqlite`：独立 SQLite 文件、真实 HTTP、生产构建及五组浏览器测试，不需要 PostgreSQL。
- `test:capacity`：10000 条历史任务、100 并发、1000 次带鉴权的列表请求；输出真实延迟和资源数据。
- `test:capacity:sqlite`：SQLite 的独立元数据列表容量测试，不代表真实上游授权吞吐。
- `reference:verify`：核验参考快照与产品样式指纹；不会覆盖业务源码。
- 浏览器测试直接启动 Playwright Chromium；Windows 也必须安装配套 Chromium，不能只依赖系统 Edge。
- 截图位于 `docs/screenshots/`，均使用虚构示例数据。

## 源码位置

```text
web/src/studio/workspace-controller.mjs  五页组合入口与显式工作区 API
web/src/studio/workspace-template.mjs    页面模板
web/src/studio/controllers/             五页各自的状态与交互
web/src/studio/core/                    共享账号、资源生命周期与下载
web/src/studio/views/                   页面呈现辅助
web/src/studio/domain/                  凭据、转换、MFA 与重登纯规则
web/src/studio/api/                     刷新、MFA、重登、测活与浏览器请求
web/src/studio/lib/                     文本、并发与请求节流
web/src/vendor/                         独立隔离的 ZIP、图标与 OTP 库
web/src/reference/session-studio.css  与用户参考资源字节一致的原样式
web/src/reference/provenance.json     来源指纹及初始迁移记录
web/src/advanced-console.jsx          原授权控制台扩展与结果互通
web/src/AuthorizationConsole.jsx      高级授权面板组合入口
web/src/authorization-console/        任务与设置 hooks、纯模型、视图及适配器
web/src/api/                          统一会话、CSRF、能力与结果导入
web/src/admin-console.jsx             管理员界面
web/src/lib/job-batches.mjs            共用批量分片与下载合并纯函数
shared/auth-contract.mjs              前后端共用的登录输入规则
src/studio-compat.mjs                 NDJSON、登录挑战、任务与结果适配
src/studio-network/                   HTTP、OAuth、MFA、测活与恢复
src/job-output.mjs                    每次运行独立输出、校验与发布
src/oauth-result.mjs                  OAuth 结果内部身份一致性检查
src/access/                          会话、模块权限与网络并发
src/web-server.mjs                    开发 Vite / 生产静态服务
src/console-server.mjs                CLI 与进程信号
src/console/application.mjs           实例组合、启动与关闭
src/console/application/              任务、队列、命令、执行、邮件、短信、Sub2API
src/console/domain/                   状态、投影、恢复与配置纯规则
src/console/infrastructure/           双数据库驱动、语义存储、加密、文件及外部客户端
src/console/http/                     JSON/NDJSON 接口适配
scripts/verify-session-reference.mjs  只读指纹核验
test/fixtures/session-studio/         独立运行的原始参考快照，供对照测试
src/                                 toSub2 后端、登录协议与辅助运行时
```

## 上游与许可证

上游：`poxiao33/toSub2`，作者 poxiao33，MIT。保留 [LICENSE](LICENSE) 及 [原始 README](docs/UPSTREAM_README.md)。

本目录为独立二开副本。参考前端来自用户提供的网页快照；初始 AST 迁移之后，产品业务模块独立维护，第三方库保留许可证注释。不包含 Session Studio 原服务端源码。toSub2 的 MIT 许可证与作者署名保留。

本轮采用模块化单体：一个 Node 调度实例、选定的 PostgreSQL 或 SQLite，
私有目录保留不可变 OAuth 结果与检查点。
内存仅保留当前队列与运行对象，历史列表直接数据库分页。
五页共享一个页面账号存储，高级面板复用同一后端任务服务；管理端和 Key 不增加角色、租户或计费。

管理端实施前恢复副本为父目录
`artifacts/sub-convert-before-admin-key-20261206.zip`；
初始实施见 [实施记录](docs/IMPLEMENTATION_STATUS_20261206.md)；
双数据库重构、容量与交付验证见 [最新交付记录](docs/DUAL_STORAGE_20261206.md)。
