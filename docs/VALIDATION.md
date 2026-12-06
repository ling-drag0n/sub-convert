# 验收记录

> 历史基线：以下是 2026-12-05 管理端加入之前的验证。
> 当前 Cookie/CSRF、PostgreSQL、工作区与管理端的实际结果以
> [2026-12-06 实施记录](IMPLEMENTATION_STATUS_20261206.md) 为准；
> 旧 Basic/Bearer、共享 token 与文件元数据描述不再适用。

验收日期：2026-12-05（Asia/Hong_Kong）。

## 模块重构与追加复审最终结果

本次追加复审的缺陷、修复及逐项功能映射见 [REVIEW_20261205.md](REVIEW_20261205.md)。以下为最后一次产品改动后的实际结果。

| 检查 | 结果 |
| --- | --- |
| `npm run check:architecture` | 136 个 JS/JSX 模块、255 条本地依赖；0 循环、0 缺失/命名导入错误、0 领域越界、0 未接线业务模块 |
| `npm run check:bootstrap` | 并发合并、超时、强制重试、旧响应保护和消费者取消专项通过 |
| `npm run check:studio` | 107 项测试通过，0 失败、0 取消、0 TODO |
| `npm run check:refactor` | 106 项测试通过，包含事务回滚、HTTP 字节边界、独立存储、执行器、恢复、关闭、邮件短信、Sub2API、选择格式及页面生命周期 |
| `npm run check` | 后端语法、凭据存储、TLS、短信供应商、任务锁、控制台、恢复退出、登录协议、密码与 MFA 回归通过 |
| `npm run build` | Vite 生产构建通过，共转换 1658 个模块 |
| `npm run test:production` | 6 项测试通过，0 失败；真实生产入口、构建资源和两层认证均通过 |
| `npm run test:ui` | 133 项五页参考浏览器断言、高级设置和高级动作专项通过；五页页面脚本错误为 0，外部请求为 0 |
| `npm run test:actions` | 501 条跨页选择、稀疏资格、分批下载/删除/上传、失败选择保留、单行请求互斥、日志顺序和内层弹窗键盘专项通过 |
| `npm run reference:verify` | 参考 JS/CSS 快照及产品样式指纹通过 |
| `npm run verify` | 完整串行门禁退出码 0 |
| `npm run preview:verify` | 新生产进程的构建页渲染、示例导入、高级面板懒加载与关闭通过；脚本错误和外部请求均为 0 |
| 参考视觉对照 | 1440px 下五页的顶部、导航、工作区、当前输入/结果面板及 MFA 目录的尺寸和计算样式与本地参考一致 |
| 浏览器响应式检查 | 320、768、1024、1440 宽度下，五个页面均无整页横向溢出 |
| 本地预览 | `http://127.0.0.1:4400/` 返回 200，标题为 `Sub Convert · 凭据工作台` |
| 初始化接口 | `/api/bootstrap` 返回 200，包含控制台令牌及后端功能标记 |
| 兼容能力接口 | `/api/v1/studio/capabilities` 通过本地控制台令牌鉴权并返回 200 |
| 原版保留 | 本轮修改限于 `sub-convert`；此前已核对原版 45 个文件与原 ZIP 的 SHA256 |

本轮主代理最终完整 `npm run verify` 退出码为 0，原始输出保存在 `tmp/review-20261205-final-verify-4.log`。构建产物来自当前全部模块，4400 已在确认无活动/排队任务后重启为本轮生产进程；最后一次前端改动完成构建后，又执行了 `preview:verify`。生产浏览器证据时间为 `2026-12-05T10:15:18.445Z`（香港时间 18:15:18），预览原始日志为 `tmp/review-20261205-preview-verify.log`。

首屏 JS 为 349.65 kB（gzip 104.70 kB），高级面板入口块为 200.01 kB、授权控制台为 87.36 kB。React、ReactDOM、图标组件及面板 CSS 在打开高级面板后才请求；本轮构建没有超过 500 kB 的分包提示。

写前 ZIP 与当前实际入口：

| 入口 | 重构前 | 重构后 |
| --- | ---: | ---: |
| `src/console-server.mjs` | 4786 行 | 17 行 |
| `src/console/application.mjs` | 无 | 178 行 |
| `web/src/studio/workspace-controller.mjs` | 3089 行 | 248 行 |
| `web/src/AuthorizationConsole.jsx` | 2305 行 | 249 行 |

代码实际移入相应职责模块，旧后端 runtime 和旧全局工作区状态已删除。AST 生成的完整文件/依赖图见 [module-graph.json](module-graph.json)。

静态服务路径穿越测试通过；符号链接逃逸测试在本机创建链接时遇到 Windows `EPERM`，该子断言未执行。Node 测试器总计显示的 skipped=0 不代表这项平台限制已经验证。

`npm run verify` 按顺序执行架构、合同、重构专项、原后端回归、生产构建、生产集成、浏览器验收与指纹核验。浏览器测试使用同一截图输出目录，不应同时启动多个实例。

## 已覆盖的前后端链路

浏览器测试启动真实本地 Node/Vite 服务，使用仓库内的模拟登录协议：

1. 切换 12 种输出格式，下载并检查 JSON、ZIP 与拆分文件。
2. 导出 `email---rt---RT`、`email---at---AT` 文本，检查脱敏预览不改变下载内容。
3. 生成 TOTP，操作本页 MFA 账户的添加、编辑、删除及 JSON 导入导出。
4. 在失效重登页填入密码与 MFA 资料，确认并启动任务，下载原始 OAuth，核对 AT、RT 和 ID Token。
5. 切换邮箱码模式，完成确认、第一次错误验证码及第二次正确验证码的续传，下载成功结果。
6. 打开高级授权与集成，读取同一任务；点击“转格式”，确认转换页出现该账号。
7. 对本地参考快照与当前五页的可见面板执行尺寸、颜色、字体等计算样式断言，并检查四种宽度。
8. 验证页面读取 capabilities，未配置 Anthropic endpoint 时禁用对应刷新；首屏不请求高级面板模块，打开后才加载。
9. 高级设置验证 SMS/Sub2API 旧查询失效、邮件校验和保存错误、保存关闭后晚到响应、巡检卸载取消，以及高级面板关闭后的结果导入取消。
10. 邮件配置手动保存仅发送一次 POST，不因 settings 状态更新再次同步。
11. 混合 OpenAI/Claude 选择变化后同步协调输出格式，合并导出保留两类账号。
12. 真实点击 MFA 文本文件按钮导入，清空文件输入，复制全部输出 `邮箱<TAB>当前验证码`；MFA 和常用邮箱操作即时更新按钮与侧栏。
13. 对非空的五页状态执行全局清空，页面数据归零，服务端已保存任务数量不变。
14. 高级面板跨 26 页选中 501 条任务；分批下载合并账号及代理，原始导出和删除失败保留剩余选择，上传部分失败保留整批。
15. 稀疏资格的设置 2FA 和上传先筛选再分批；单行上传不清除其他选择。
16. 输入请求期间禁止行下载，下载期间禁止换号，完成后恢复；状态变化复位忙碌状态，关闭面板不接受迟到回写。
17. 首次日志请求延迟时不重叠轮询；五类内层弹窗通过 Tab、Shift+Tab 和 Escape 验证。

工具测试另行覆盖：

- 12 格式语义与往返、拆分分组、独立 ZIP 解压、邮箱 Token、RFC 6238 向量及参考引擎合成值标记。
- 仅在本机控制台令牌失效时重试；上游业务 403 不重复刷新或登录；全部任务按分页选择集导入。
- 本机队列、邮箱锁、完整 OAuth、challenge 客户端绑定、错误码重试、并发续传、取消及过期清理。
- 刷新身份一致性、乱序/缺项 MFA、真实响应格式的 mock 测活、SSE/NDJSON、认证错误与恢复、响应体限制、超时和取消。
- 密码、Token、验证码等敏感数据脱敏。
- 本次 run 缺失、截断或没有生成新输出时失败，旧正式文件继续保留；有效结果才替换旧文件。
- 旧 challenge 不能取消同邮箱新操作，完成后的取消不返回假成功，未知验证类型与非对象 JSON 返回明确错误。
- MFA 白名单过滤上游敏感字段；OAuth 字符串错误、SSE 多行、NDJSON result 与 recovery ID 上下游映射。
- 前后端共用手机号、手机验证码、邮箱验证码与登录密钥规则。
- create/start/close 分离，双实例隔离，启动绑定失败释放 HMR，关闭等待在途创建命令且不提交新任务。
- 旧 child 迟到写入与 seed 写入不污染新 run，取消后的错误不改变终态；单任务停止等待真实退出、超时升级 SIGKILL，未确认退出时明确失败。
- 代理重试终止先使旧 run 失效，检查点不会被旧 close 恢复，不重复通知失败或调度。
- 删除先等待进程退出，删除目录期间并发查询不会恢复已删除任务。
- 工作区销毁清理监听、计时器、对象 URL 和待决对话 Promise；父信号取消执行完整清理。
- 文件/剪贴板延迟结果在清空、销毁或新导入后失效；MFA 旧查询失败不覆盖新请求。
- 账号 UID 变化时迁移选择集；侧栏、拆分摘要和页面状态各有唯一所有者；图标限定在对应工作区文档。
- 创建任务失败或关闭时恢复旧凭据、清理目录；metadata 提交前对查询及调度隐藏；调度异常不回滚已提交任务。
- 分块 UTF-8 正文不乱码，正文按原始字节限制，非对象 JSON 在合同层返回 400。
- 巡检配置快照隔离、串行写入/清除和关闭收尾；失败后允许后续保存。

生产集成启动独立临时数据目录和真实 `--production` 服务，逐项验证未认证的页面/API/bootstrap 返回 401、Basic/Bearer、业务令牌 403/200、HTML 与 dist 字节相同、GET/HEAD、版本缓存、SPA、缺失资源及源码路径 404；不创建真实授权任务。

另用真实浏览器访问持续运行的 `127.0.0.1:4400` 生产服务，验证编译后的模块实际执行与高级面板加载。证据见 [production-browser-evidence.json](screenshots/production-browser-evidence.json)，截图使用页面自带虚构示例。

浏览器使用项目内 `test/fixtures/session-studio/` 的参考快照，测试不依赖父目录的抓取文件。机器可读证据见 [reference-evidence.json](screenshots/reference-evidence.json)。

截图目录内的 `reference-failure.png` 及早期 desktop/mobile 文件是历史产物；成功测试已经移除互斥的 `reference-browser-failure.json` 与 `reference-browser-server.log`。当前结果以 `reference-evidence.json`、`production-browser-evidence.json` 和本页列出的截图为准。

本次中间验收发现旧执行器测试用固定 10 毫秒等待代替完成通知，已改为等待 `onSuccess` handshake，保留原断言并设置 5 秒超时；浏览器脚本补齐账号标签切换、Windows 剪贴板 CRLF、逐页等待和 180 秒总时限。独立审查并发执行测试时另有一次 Windows 子进程退出码 `3221226505`，该文件单跑及整组随后均通过；最终主代理串行门禁没有复现。中间失败日志保留在 `tmp/review-20261205-*`，最终记录使用上列 `final-verify-4.log`。

## 参考一致性与保留差异

参考 CSS 与抓取原文件的 SHA256 相同：

```text
978b9920451c015dedb299004dbfb02dd4aca4991e71ab0c628dacfce32db639
```

保留 Sub Convert 品牌、本机任务保存说明，以及失效重登页的“高级授权与集成”入口；测活并发提示按本页真实行为修正。上述可见区域对照不代表全部弹窗、所有数据状态或原站服务端实现已逐像素验证。

## 验证边界

未使用真实账号执行登录、刷新或模型测活，未调用真实短信购买、外部号池上传或自配 MFA 上游。上述集成结果基于模拟协议和 mock 网络响应；真实账号与外部服务仍需在实际环境验证。

OpenAI 刷新采用原项目默认配置；Anthropic 刷新及外部 MFA 查询依赖服务端配置。抓取文件包含前端实现和请求合同，原站后端由本项目的本地兼容层替代，服务端行为没有宣称完全相同。

调整前代码恢复副本：

```text
../artifacts/sub-convert-before-modular-refactor-20261205.zip
SHA256 5C14F7A7C233957385FC6F8EA56200B8ABC6F0ED46D261583B4AEEA68E972F9B
```

该 ZIP 已重新验证包含 135 个条目，包含前后端源码、合同、测试和文档，不含 node_modules、真实任务或系统凭据。哈希与写前记录一致。

追加复审前另有固定基准：

```text
../artifacts/sub-convert-before-review-20261205.zip
234 项
SHA256 90A62788027CC2A38AAA34F4695A106ACB1F241C4377E7A19B774B20F2EB4F98
```

设计决策、状态及资源所有权、双轴审查收口见 [ARCHITECTURE_REVIEW.md](ARCHITECTURE_REVIEW.md)。

截图均来自真实浏览器，账号与凭据为虚构示例：

- [格式转换](screenshots/reference-current-convert.png)
- [拆分与组合](screenshots/reference-current-split.png)
- [邮箱 Token](screenshots/reference-current-email-token.png)
- [失效重登](screenshots/reference-current-relogin.png)
- [MFA](screenshots/reference-current-twofa.png)
- [移动端](screenshots/reference-mobile.png)
- [生产模式格式转换](screenshots/production-convert.png)
- [生产模式失效重登](screenshots/production-relogin.png)

## 后续并发专项

2026-12-05 追加复核修复了准备失败、同步/异步启动异常后剩余队列不推进的问题，新增 4 个回归；两个旧 seed 测试改为等待失败通知，保留结果断言。

本轮执行器及页面并发专项 30/30、重构回归 110/110、业务合同 107/107、架构门禁、邮箱锁 smoke 和恢复/关闭 smoke 均通过。独立端口和临时目录的模拟实验验证了 60 任务分波完成、20 个子进程峰值、100 个同邮箱请求只创建一次、取消和关闭后子进程归零；并测量了 200/1000 条历史任务的列表响应。

完整方法、数据与未覆盖的真实协议/DPAPI/持续负载范围见 [CAPACITY_REVIEW_20261205.md](CAPACITY_REVIEW_20261205.md)，原始结果为 `tmp/capacity-review-20261205-result.json`。4400 服务未在本轮重启，后端修复于下次重启生效。
