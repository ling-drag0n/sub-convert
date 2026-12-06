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
cd "D:\github-project\gpt授权工具\sub-convert"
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
| 格式转换 | JSON、JSONL、TXT、文件/文件夹/剪贴板导入、ChatGPT Session 页面、搜索/状态筛选、多选、刷新选中、脱敏预览、合并下载、逐账号 ZIP |
| 拆分 / 组合 | 共享当前账号及选择集，按每份数量/文件份数均衡拆分，12 种输出格式、文件名前缀、准确范围、单份下载、ZIP |
| 邮箱 Token | 当前账号或文件/文件夹输入，分别导出 RT/AT，每条为 `email---rt/at---token`，含统计与预览打码 |
| 失效重登 | 自动识别、密码/MFA/邮箱验证码模式，顺序/并发任务，NDJSON 进度、邮箱/手机续传、停止、测活、12 格式结果下载 |
| 2FA / MFA | 本地 TOTP、文本/文件输入、在线邮箱查询、本页常用邮箱、页面账户新增/编辑/删除、JSON 导入导出 |

“失效重登”右上角的 **高级授权与集成** 保留原 toSub2 控制台：短信平台、邮件 API、代理、日志、2FA 设置、密码添加、Sub2API 上传及巡检。完成结果可以导回格式转换。

页面账号、MFA 密钥及常用邮箱驻留当前页面内存。刷新页面会清空这些数据；
后台任务、Key、配置和按工作区加密的凭据保留在所选数据库。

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
- 高级面板中单任务“转格式”只读取对应任务；批量操作只读取所选任务。
- 结果通过显式 `workspace.importCredentials()` 导入转换页，与拆分、邮箱 Token 共享当前账号集。
- 五页工作台使用本站 `/api/v1/*` 合同接口，高级控制台使用 `/api/jobs/*`；两者共享同一任务队列和鉴权客户端。
- 浏览器以 HttpOnly Cookie 维持会话，写请求使用 CSRF；启动类操作不自动重放。
- 所有业务请求指向本机服务，不依赖 Session Studio 原服务端。
- OpenAI 刷新由本机调用 OAuth 接口。测活默认由本机调用 Codex Responses；认证失效可补充资料后重登一次并复测。
- 页面读取后端能力；未配置 Anthropic token endpoint 时禁用对应刷新操作。
- 在线 MFA 只读取当前工作区已保存的密钥；其他邮箱需要配置上游。

## 配置与数据

管理员在 `/admin` 管理短信平台、邮件 API、Sub2API 目标及服务器代理。
Key 使用这些预配置集成，不读取平台密钥、不覆盖全局设置。

- 浏览器不持久保存访问 Key、管理员密码或集成密钥。
- 任务目录默认 `tmp/chatgpt-onboarding-console/`，可以用 `ONBOARDING_OUTPUT_ROOT` 覆盖。
- 任务元数据只存储在所选 PostgreSQL 或 SQLite；凭据和集成配置使用 AES-256-GCM 加密。
- 应用主密钥来自 `SUB_CONVERT_MASTER_KEY_FILE`，需与数据库及私有任务目录分别备份。
- DPAPI/Keychain 仅供显式旧数据导入，不作为日常存储。
- 全局垃圾桶按钮只清空页面内存，不删除后端任务。
- 删除后端任务沿用原控制台的确认交互。

### 访问边界

- 页面和纯本地转换、拆分、导出、TOTP 始终公开。
- 后台模块可设为关闭、Key 授权或访客公开；默认需要 Key。
- 一个 Key 对应一个共享工作区，不同 Key、不同访客的任务和凭据隔离。
- 管理员只有一个账号，没有注册、角色、租户或计费。
- Key 可配置模块、有效期、启停和并发；撤销或到期会取消相关后台工作。
- 旧 Basic/Bearer 门禁与 `x-console-token` 已退休。
- 当前采用单应用调度实例，数据库锁阻止同一数据库启动第二个调度器。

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
# 指向专用测试数据库；每个测试创建独立 schema，使用 mock 上游。
$env:SUB_CONVERT_TEST_DATABASE_URL = "postgresql://sub_convert:sub_convert_dev_only@127.0.0.1:55439/sub_convert_dev"
npm run verify
npm run test:access
npm run test:database
npm run test:backends
npm run test:sqlite
npm run test:capacity
npm run test:capacity:sqlite
```

完整门禁按顺序执行以下检查，也可以单独运行：

```powershell
npm run check:architecture
npm run check:bootstrap
npm run test:access
npm run test:database
npm run check:studio
npm run check:refactor
npm run check
npm run build
npm run test:production
npm run test:ui
npm run reference:verify
```

- `check:architecture`：AST 检查相对依赖、命名导出、循环、领域边界、真实入口可达性和组合入口预算。
- `check:bootstrap`：初始化请求合并、超时、强制重试与独立消费者取消。
- `check:studio`：12 格式、参考业务合同、脱敏/身份保护、RFC 6238、网络响应与取消、真实本地队列及验证码续传、接口分页与 Cookie 会话。
- `check:refactor`：应用创建/启动/关闭、任务执行与持久化、邮件/短信取消、Sub2API、共享账号及页面生命周期。
- `check`：上游后端回归测试，使用本地 mock。
- `test:ui`：真实浏览器与真实本地 Node/Vite 服务，模拟授权协议；覆盖导入、导出、ZIP、拆分、MFA、任务创建/日志/转格式、设置保存/取消及过期响应，以及 320/768/1024/1440 宽度。
- `test:actions`：高级面板 501 条跨页选择、资格筛选、分片下载与失败保留、单行上传选择范围、状态切换、日志顺序轮询及弹窗键盘操作。
- `test:admin-ui`：真实数据库与生产构建，覆盖登录、秘密保存/清除、
  取消与过期响应、Key 编辑/启停/轮换/撤销、切工作区及四种宽度。
- `test:production`：先构建，再启动真实生产服务，验证公开页面、Cookie/CSRF、旧 token 拒绝、静态资源与 SPA 回退。
- `test:database`：真实 PostgreSQL 的工作区隔离、事务竞争、管理员/Key、撤权和重启恢复。
- `test:backends`：相同存储合同分别验证 PostgreSQL 与 SQLite，覆盖事务和审计回滚。
- `test:sqlite`：独立 SQLite 文件、真实 HTTP、生产构建及四组浏览器测试，不需要 PostgreSQL。
- `test:capacity`：10000 条历史任务、100 并发、1000 次带鉴权的列表请求；输出真实延迟和资源数据。
- `test:capacity:sqlite`：SQLite 的独立元数据列表容量测试，不代表真实上游授权吞吐。
- `reference:verify`：核验参考快照与产品样式指纹；不会覆盖业务源码。
- Windows 浏览器测试优先使用已安装的 Edge；其他环境可先运行 `npx playwright install chromium`。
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
