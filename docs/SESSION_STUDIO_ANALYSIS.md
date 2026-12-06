# Session Studio 解剖与融合记录

日期：2026-12-05。对象：用户保存的 HTML、`Session Studio_files` 与此前 `session-ameng2027-crawl` 快照。

## 结论与本轮修正

最初版本是风格实现，结构、视觉密度及功能存在差异。第一轮从参考页面迁移业务并接入本机接口；本轮审查进一步拆分产品业务、第三方库和请求模块，移除原始大引擎的全绑定导出，修正结果、身份及挑战生命周期，再以本地参考页面做浏览器对照。

原站服务端没有包含在这些文件内。前端合同可以检查，后端由本项目兼容实现并独立验证。本机任务保存行为与原站临时任务不同，页面说明已调整。

## 文件核验

| 资源 | 字节 | SHA256 |
| --- | ---: | --- |
| `index-zE79gRGo.js` | 329825 | `528066ae4e575ae8a9128e8ad4669eee145dff31f39313b8a8decc364aa3cbff` |
| `index-BUQolv_s.css` | 38503 | `978b9920451c015dedb299004dbfb02dd4aca4991e71ab0c628dacfce32db639` |

保存资源与此前抓取资源的对应 SHA256 完全一致。HTML 含扩展注入，实际页面以脚本创建的 `#app` 为准；未带入密码扩展、翻译扩展及 Cloudflare beacon。

初始导入使用 AST 核对指纹并分离页面和业务，保留第三方库许可证。该一次性导入器及旧的大引擎已移出活动源码，避免后续重导覆盖产品修改。现在运行 `npm run reference:verify` 只核验参考 JS/CSS 和产品样式，不生成或改写业务源码。

当前源码分层：

```text
studio/workspace-*    页面挂载、模板、元素与状态
studio/domain/       凭据、转换、MFA、刷新与重登规则
studio/api/          重登、测活请求与流解析
studio/lib/          输入、并发、节流
vendor/              第三方 ZIP、图标与 OTP 实现
api/                 唯一鉴权客户端和结果加载
```

跨模块只公开实际使用的语义 API，不再公开全部原始混淆绑定。五页控制器仍较大，后续拆分按页面职责进行；不能把换目录等同于完成全部架构治理。具体发现、修正与剩余债务见 [审查报告](ARCHITECTURE_REVIEW.md)。

父目录 `artifacts/session-reference-analysis/` 包含：

- `reference.pretty.mjs`：完整 AST 格式化，9804 行。
- `reference-contract.json`：五页控件、选项与默认值。
- `saved-native-dom.html`：排除扩展、SVG 噪声后的结构。
- `reference-css.json`：441 条 CSS 规则及媒体条件。

## 视觉合同

| 项目 | 参考值 | 上一版 |
| --- | --- | --- |
| 顶部 | 60px，`#252b27` | 76px 白色 |
| 桌面侧栏 | 182px，`#e9ece8` | 220px |
| 工作区 | 20px 内边距 | 38px/40px |
| 背景 | `#f3f5f2` | 另设方案 |
| 主文字 | `#202522` | 自定义层级 |
| 主绿色 | `#167457` | 自定义绿色 |
| 字体 | Segoe UI / Microsoft YaHei / Arial | 自定义字体栈 |
| 断点 | 1260 / 980 / 640 | 1180 / 767 / 380 |

`web/src/reference/session-studio.css` 与参考样式字节一致。1260px 收紧侧栏，980px 转横向导航，640px 压缩移动布局。

保留的二开差异：Sub Convert 品牌、失效重登页的高级授权入口、本机任务保存说明、控制台令牌鉴权。

## 格式转换与模型

`parseSessionCredentials` 归一化记录包括：

```text
uid / sourceName / sourcePath / sourceFormat
provider / accountType / email / name
accessToken / refreshToken / idToken / inputIdToken
apiKey / sessionKey / sessionToken
accountId / userId / organizationId / workspaceId
clientId / scopes / tokenType / expiresAt
disabled / isActive / raw
```

按平台、类型与账号身份去重。文件/文件夹/拖放、JSON/JSONL/TXT、嵌套凭据、Session 和部分裸凭据共用解析链路。

| 格式 | 主要结构 |
| --- | --- |
| sub2api | `exported_at/proxies/accounts`，账号内 `credentials/extra` |
| Claude Code | `claudeAiOauth`，毫秒过期时间、scopes |
| Claude Session | `sessionKey` |
| Anthropic API | `ANTHROPIC_API_KEY` |
| CPA | `type:codex`、蛇形 token、账号/计划/禁用标记 |
| Cockpit | `type:codex`、token、account_note |
| 9router | `provider:codex/authType:oauth/providerSpecificData` |
| Codex | `auth_mode/OPENAI_API_KEY/tokens/last_refresh` |
| AxonHub | `auth_mode/tokens`，缺失 RT 的显式占位标记 |
| Codex-Manager | `tokens/meta` |
| Session | `user/account/accessToken/refreshToken/idToken` |
| 通用凭据 | `format:session-studio-credentials/version/accounts` |

除 sub2api/通用凭据外，单账号输出对象，多账号输出数组。平台/类型不兼容时禁用并显示原因。

原参考引擎两项兼容行为已纳入测试：

1. 部分 OpenAI 旧格式缺真实 ID Token 时，从已有身份生成 `.synthetic` 元数据；这不是签名有效的服务端 Token。CPA 含 `id_token_synthetic`。`portable/session/Codex-Manager` 使用 `inputIdToken`，不混入合成值。
2. AxonHub 缺 RT 时输出 `__missing_refresh_token__` 并标记占位；刷新逻辑拒绝把它当成可用 RT。

“可尝试刷新”表示存在 RT，不是完成在线验证。刷新前检查停用、provider、类型、服务端能力与身份一致性，失败保留原记录。

## 拆分与组合

- 默认前缀 `session`，默认数字 5。
- `size`：每份最多 N 个。
- `parts`：最多 N 份，按剩余记录/剩余份数向上取整，保持顺序、均衡分配。
- 共享当前选择集，支持 12 格式。
- 清单显示文件名、账号数和真实范围；支持单份与 ZIP。
- 组合输出一个合并文件，不生成新凭据。

## 邮箱 Token

来自当前账号、文件或文件夹。分别提取真实 RT/AT，去重后逐条输出：

```text
demo@example.test---rt---REFRESH_TOKEN
demo@example.test---at---ACCESS_TOKEN
```

这与上一版 `email|RT|AT` 混排不同。RT/AT 勾选影响实际输出；预览打码只影响显示，下载/复制保持完整。分别统计账号、RT、AT、行数。

## 失效重登

解析器支持 JSON/JSONL/CSV/TSV、分隔/标签文本、`password/totp_secret` 及非严格转义键名。页面可自动识别、选择密码+MFA 或邮箱码，逐账号校验缺项/冲突。

```text
识别资料 → 确认 → 排队 → 运行
  ├─ 邮箱验证码 challenge → resume
  ├─ 手机号 challenge → phone OTP → resume
  ├─ 失败 → 保留错误分类
  └─ 成功 → 原始 OAuth / 12 格式下载 → 可选测活
```

顺序/并发受页面与本机队列约束，同邮箱不并发。取消中止请求及仍运行的兼容任务。

邮箱码、国际手机号、SMS/WhatsApp 与手机验证码共用随机 challenge ID，绑定客户端；过期或其他客户端提交返回错误。

测活仅在用户点击确认后执行，普通登录不发送题目。认证失效允许补资料、重登一次并复测；其他错误直接显示。恢复 ID 有客户端绑定与有效期。

远端会话管理保留官方页面跳转，不伪造“退出全部会话”服务端操作。

## MFA

上半区：文本/文件输入、Base32/otpauth、SHA1/256/512、位数/周期、动态结果、复制全部、清空。

下半区：

- 在线邮箱查询：单/多邮箱、常用邮箱、倒计时、过期查询及失败退避。
- 当前页面账户：平台、邮箱、备注、密钥、添加/编辑/删除、JSON 导入导出。

页面密钥和常用邮箱驻留内存。在线接口优先读本机已保存密钥，其他邮箱依赖上游；无数据返回未找到。多邮箱按身份匹配，乱序/缺项不串号。

## 后端融合与保留功能

`studio-compat.mjs` 实现 `/api/v1/*`，复用邮箱锁、队列、协议进程、交互输入和导出文件。`studio-network.mjs` 处理刷新、MFA、测活；详细合同见 [INTEGRATION.md](INTEGRATION.md)。

原控制台通过按需加载的对话框保留：

- 队列、协议日志、手工验证码。
- 邮箱 API、短信平台、代理。
- 重新授权/完整重登、2FA 设置、密码添加。
- Sub2API 上传、分组与异常账号巡检。
- 本机授权结果导入格式转换。

上一版简化五页移出活动代码树，完整恢复副本保留在父目录 ZIP，避免两套格式算法并存。

## 验收口径

- 引擎：12 格式、Session 往返、兼容、拆分、邮箱 Token、MFA、脱敏、合成值、刷新身份保护。
- 接口：真实本机队列 + mock 协议，验证码续传、客户端绑定、取消、完整 OAuth。
- 网络：mock、RFC 向量、乱序 MFA、SSE/NDJSON、认证错误、超时/取消和恢复。
- 浏览器：操作、下载/ZIP、MFA CRUD、高级控制台、四种宽度与本地参考几何/样式对照。
- 未执行真实账号登录、短信购买、模型额度消耗或自配上游调用。
