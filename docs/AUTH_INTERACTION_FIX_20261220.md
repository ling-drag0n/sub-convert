# 邮箱验证码交互与勾选框复核（2026-12-20）

## 结论与复现

用户日志已经进入邮箱验证，并非协议层把邮箱页识别成了 MFA。
缺陷发生在协议输出到控制台状态的同步：

1. 原观察器每次扫描 `parserTail + 新日志`，保留最近 2000 字符历史。
2. 邮箱提示先将任务设为 `email_otp`。
3. 后面的 MFA 判断又命中历史 `TOTP 2FA challenge reached`，改回 `working`。
4. Studio 只在 `job.status === "email_otp"` 时返回邮箱验证挑战，因此弹窗没有出现。

修复前，本地回归真实得到 `actual: working / expected: email_otp`。
还复现了 stderr 插入 stdout 半个提示后，邮箱提示拼接失败。
前一轮 CLI 并发测试没有覆盖这个浏览器交互，不能作为该链路正确的证据。

## 实现

- `src/console/application/protocol-observer.mjs`
  - 按换行或完整交互提示切分新记录，按真实到达顺序处理。
  - 只保留未完成记录，不反复处理已消费的历史 MFA、邮箱或手机提示。
  - stdout、stderr 分别保留有界缓冲，分块提示不再被其他流插断。
  - 无换行的 readline 提示立即更新状态。
  - 错误验证码信息跨记录保留到下一次提示，重发或新挑战后清除。
  - 终态任务不再触发迟到提示的邮件、短信轮询。
  - `flush()` 在进程关闭时处理没有末尾换行的错误。
- `src/console/application/job-execution.mjs`
  - 显式传入 stdout/stderr 来源，关闭时刷新未完成记录。
  - 新运行清除邮箱验证码拒绝标记。
- `src/studio-compat.mjs`
  - 将邮箱验证码拒绝标记映射为 `oauth_invalid_code` / `invalid_code`。
  - 前端已有对应文案；错误验证码重新弹窗时会明确显示“验证码不正确”。

全量控制台 smoke 曾检出一次记录化后的回归：发送短信失败的换号文案被下一条
手机号提示覆盖。本轮已保留 `phoneError` 对应的换号提示，并补充独立回归；
随后控制台 smoke 通过。

## 统一选择框（后续按用户要求合并）

首轮曾给两个独立框加上“测活／复制”标签；用户进一步要求只保留一个框，
本次已删除双集合，而非仅隐藏其中一个控件。
Studio 现在只维护一个 `selected` 集合，复制、测活和优惠检测共用同一选择。
每个操作按结果能力过滤：

- 测活：只处理选中集合中的 OAuth 结果。
- 复制 Session：只处理选中集合中的完整 Web Session。
- 复制 AT：处理选中集合中有有效 AT 的 OAuth / Web 结果。
- 优惠检测：只处理选中集合中的 Web 结果。

界面统一为：

```text
每行：[ ] 选择
顶部：[ ] 全选账号
```

Web 结果仍可选择用于复制和优惠检测；失败、未完成或没有可用结果的行不渲染选择框。
选择顺序保存在 `Set` 中，批量复制按用户勾选顺序输出。
授权完成后默认不自动选中，重新授权、修改验证码、删除、切换模式或筛选时清理
受影响的选择。全选只作用于当前可见的可操作结果，支持半选状态。
复制 Session、AT 和测活按钮分别显示适用账号数量，混选时跳过不适用账号；
复制通知明确显示跳过数量。

复查还确认并修复了两个交互边界：

- 勾选后重绘整个结果列表会令键盘焦点落回 `BODY`。
  浏览器回归先真实失败，修复后按账号 UID 恢复原勾选框焦点。
- Web 原始 Session 缺失或 AT 字段不一致时，只看 credential AT 会错误启用复制。
  现在 Session / AT 按钮都检查完整且一致的 Web 结果；
  有后端 jobId 时仍可独立选择检测优惠。

涉及：

- `web/src/studio/views/relogin-view.mjs`
- `web/src/studio/controllers/relogin-controller.mjs`
- `web/src/studio/workspace-template.mjs`
- `web/src/studio/workspace-elements.mjs`
- `web/src/studio/workspace.css`

## 验证

### 首轮邮箱状态修复：Windows 本地后端回归

```powershell
node --test --test-reporter=spec --test-timeout=60000 `
  test/protocol-observer-state.mjs test/console-execution.mjs `
  test/console-job-commands.mjs test/console-mail-automation.mjs `
  test/console-sms-automation.mjs test/studio-compat.mjs `
  test/studio-compat-races.mjs test/console-auxiliary.mjs `
  test/authorization-mode-jobs.mjs
```

结果：135 passed，0 failed。

另外通过：

- `test/console-smoke.mjs`
- `test/console-restore-shutdown-smoke.mjs`
- `test/sms-provider-console-smoke.mjs`

### 首轮邮箱状态修复：Linux Docker 回归

使用已缓存的 `node:22.23.2-bookworm-slim`，只读挂载当前工作区到 `/app`，
`--network none --cpus 2 --memory 1536m --pids-limit 256`。

```text
node --test --test-timeout=60000
  test/protocol-observer-state.mjs test/console-execution.mjs
```

结果：70 passed，0 failed。此处是 Linux Node 测试容器，不是新构建的生产应用镜像。

### 浏览器交互

```powershell
npm run build
npm run test:auth-interaction
```

该回归已接入 `test:ui`；观察器单测也已接入 `test:protocol-runtime`。

- `test/totp-email-browser.mjs`：
  - 真实本地后端、真实协议子进程、真实 Studio API。
  - 不拦截本地 API 来伪造邮箱挑战；只阻止外网请求。
  - 自动 TOTP 后邮箱弹窗出现且输入框聚焦。
  - 错误验证码显示错误并可重填；正确验证码完成；第二次任务可取消。
- `test/relogin-selection-browser.mjs`：
  - 验证 OAuth / Web 每行均只有一个“选择”框，旧双框选择器已移除。
  - 顶部一个全选、失败行无框，同一选择分别驱动复制与测活。
  - 授权完成不自动勾选，手动勾选重绘后仍保留键盘焦点。
  - 浅色/深色主题 DOM、样式与对比度。
  - 360px 移动端无页面横向溢出，每行只有一个选择标签。
  - 该界面测试使用本地模拟授权响应，不证明真实上游授权成功。

两个浏览器回归均通过，外网请求数为 0。
原有 `authorization-copy-browser.mjs` 和 `relogin-layout-browser.mjs`
也通过；布局回归覆盖 12 组视口/主题。
生产前端构建、架构检查与 `git diff --check` 通过。
构建仍提示主 bundle 大于 500kB，本轮没有把该提示宣称为性能优化完成。

### 单一选择框的追加回归

```powershell
node --test --test-timeout=60000 `
  test/protocol-observer-state.mjs test/relogin-copy-selection.mjs `
  test/promotion-studio.mjs test/authorization-copy.mjs `
  test/workspace-lifecycle.mjs test/workspace-controls.mjs test/theme-contract.mjs
```

结果：61 passed，0 failed。覆盖混合结果能力过滤、选择顺序、全选半选、
不可操作结果、busy 状态事件、剪贴板失败，以及删除/清空/切换后的状态清理。

对最终构建顺序执行以下 6 组浏览器测试，全部通过：

```text
test/authorization-copy-browser.mjs
test/promotion-browser.mjs
test/relogin-layout-browser.mjs
test/relogin-selection-browser.mjs
test/relogin-workspace-browser.mjs
test/totp-email-browser.mjs
```

构建、架构检查与 `git diff --check` 通过。没有改动真实认证或安全挑战算法。

## 部署边界

修改与构建结果保留在本地工作区；未发布镜像、未部署服务器。
服务器需使用包含本轮后端和前端的新镜像，单纯重启旧镜像不会带上修复。
本轮没有执行真实账号登录，也没有重新测定真实上游授权并发上限。
