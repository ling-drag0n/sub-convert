# AUTH RT / WEB 授权复核（2026-12-20）

> 此文件记录独立 OAuth 重构前的首轮审查。后续已移除新 AUTH 的 WEB 前置，
> 并修复 RT 刷新锁、超时、Session 分片和恢复边界。
> 当前结论与验证范围见 `AUTHORIZATION_DEEP_VERIFICATION_20261220.md`。

## 结论与验收边界

- 已验证本地调度、资源准入、事务隔离和模拟认证流程。
- 未执行真实账号批量登录，未测得真实上游授权的并发容量或成功率。
- 原始 `BlockingIOError: [Errno 11]` 和 `SIGABRT` 的故障机根因尚未确定。
- 本轮修改留在当前工作区，未部署、未重启生产服务；参考项目只读。

## 三条链路不是同一件事

```text
当前：新 AUTH RT
  ChatGPT Web 登录 → 认证 Cookie/checkpoint
    → Codex OAuth → 回调事务校验 → authorization_code 换票
      → AT / RT / ID 身份一致性检查 → OAuth 结果

当前：新 WEB
  ChatGPT Web 登录 → Web 回调
    → /api/auth/session → 原始 Session / Cookies / AT
      → WEB 结果（不要求或生成 OAuth RT / ID）

当前：已有 RT 刷新
  原 OAuth 结果 → grant_type=refresh_token
    → 校验刷新身份 → 新 OAuth 结果
```

源码入口：

- `src/protocol-login.mjs:715-760`：新 AUTH RT 先调用 `loginChatgptWeb()`，
  再调用 `runCodexOauth()`；未恢复 checkpoint 时都会经过此前缀。
  此处并不要求先创建 WEB 结果文件，缺少 NextAuth Cookie 时仍会尝试用认证 Cookie 继续。
- `src/protocol-login.mjs:731-744`：WEB 在读取 Session 并保存结果后结束，
  不进入 Codex OAuth 换票。
- `src/protocol-login.mjs:421-435`、`2269` 起：RT 刷新在完整登录分支前执行，
  不调用 `loginChatgptWeb()`。

## 与参考项目的实际差异

参考目录：

`D:\github-project\teamxxxx5x\协议team\team-seat-console-source\team-seat-console`

### 新 OAuth RT 授权

- `account_flow/oauth.py:1005-1019`：
  `created → OAuthClient → bootstrap → identify`。
- `vendor/codex_oauth/oauth.py:1452-1455`：
  直接构造 OAuth authorization URL，不先创建 ChatGPT NextAuth 事务。
- `vendor/codex_oauth/oauth.py:991-1026`：
  ChatGPT Session 读取是可选动作，没有浏览器 Session 时可返回
  `no_browser_session`，不是新 OAuth RT 的前置条件。

因此，当前工具的“WEB 登录前缀 + 第二次 OAuth”与参考项目的独立 OAuth
入口不是同一套实现。这个架构差异已确认，但不直接证明当前组合协议无效，
也不证明它触发了本次 EAGAIN。本轮没有把未经真实上游验证的新入口替换为默认流程。

### WEB 与已有 AT/RT 导入

- 参考 `team_ops/protocol_adapter.py:2518-2597,2694-2749`：
  密码 WEB 登录调用 Registrar，完成 Web 回调后取得 Session。
- 参考 `vendor/registration/register/protocol_registrar.py:2147-2269`：
  Web 成功要求 AT、Session Cookie 和空间身份，并提供登录后身份核验。
- 参考 `team_ops/protocol_adapter.py:2407-2488`：
  `login_access_token()` 使用已有 AT 和空间 ID，不等同于“邮箱密码新获取 RT”。
  RT 是后续刷新材料，不是 Team API 的 bearer。

不要把“导入已有 AT/RT”“新 OAuth 授权”“WEB Session 登录”混为同一入口。

## 本次日志能定位到哪里

```text
WEB authorize 302 → email-verification
  → 密码优先分支
    → 请求认证请求头所需的令牌
      → BlockingIOError
```

- `src/protocol-login.mjs:1275-1280`：
  先等待请求头准备，再调用 `authorize/continue`。
- `src/protocol-login.mjs:972-995`：
  最后一条令牌请求日志位于异步调用之前。
- 日志没有出现后续 `POST /api/accounts/authorize/continue`，
  更没有到达第二段的 `Start Codex OAuth flow`。
- 这足以定位失败阶段；不足以确定是进程创建、线程、管道、网络句柄、
  Python 扩展或其他具体资源造成的 EAGAIN。
- `email-verification` 的 URL 落点本身，也不足以证明密码优先分支符合
  该次真实上游事务的状态约束。现有模拟用例只验证本项目设定的协议合同。

故障机下一次诊断需保留以下脱敏字段：

`code / operation / exceptionType / errno / file:line:function / exitCode /
signal / 镜像 tag+digest / 源码 commit`。

不需要账号密码、Cookie、令牌、验证码或完整请求 URL。

## 本轮已修复的确定问题

实现：`src/oauth-transaction.mjs`。

1. **OAuth 回调未关联本次 state**
   - 现严格核对 state，拒绝缺失、重复和不匹配值。
   - 回调 scheme、host、port、path 及预配置 query 必须匹配 redirect URI。
   - 错误回调与缺失/重复 code 不进入换票。
2. **恢复 checkpoint 会覆盖显式邮箱**
   - 现先核对邮箱与 `chatgpt_base/auth_base`，再恢复 Cookie 和账号。
   - 未指定任务邮箱时，checkpoint 自身也必须包含非空账号邮箱。
   - 不匹配时直接失败，保留 checkpoint 和已有结果，不静默改用另一账号。
3. **无效回调提前写 Session 文件**
   - 现先校验回调，再保存最终 Session 或执行令牌交换。
   - 新流程保存 `callback_ready` 前也执行校验。
   - `both` 模式的最终 Session 延后到成功换票、写入 OAuth 结果之后。
     换票失败时两份旧结果保持不变，checkpoint 保留；
     Session-only 和显式禁用导出仍不换票。
4. **日志输出原始 OAuth code/state**
   - 回调日志改用现有 `safeUrl()` 脱敏。
5. **换票后的恢复状态仍含一次性 code**
   - 发起换票前，checkpoint 回退为可重新启动 OAuth 的认证 Cookie 状态，
     不再保留旧 code。远端处理结果不确定或本地落盘失败后，恢复流程获取新 code。
   - OAuth 结果写入成功后立即清除 checkpoint，再保存可选 Session 文件。
     Session 写入失败也不留下已消费的回调供下次重放。

模拟服务器此前固定返回 `mock-state`，会掩盖真实事务边界缺陷；
现改为回显各次授权请求的 state。

这些修复不等于修复了原始 EAGAIN，也没有移植参考项目的安全挑战实现。

## 真实验证记录

修复前执行新增本地协议用例，复现了错误 state/端口仍换票、
错误 checkpoint 邮箱仍成功，以及失败前覆盖 Session 文件、日志暴露回调值。
修复后：

```powershell
npm run test:auth-transaction
# 新增事务单元 + 协议测试：21 passed
```

相关回归实测：

```text
OAuth/WEB/事务/刷新/模式切换：50 passed，0 failed
完整协议/密码MFA/认证偏好/空间：4 组 passed
  其中认证偏好：48 个本地模拟场景
test:protocol-runtime：143 passed，2 个 Linux-only skipped，0 failed
架构检查：passed，0 cycles，0 unresolved imports
git diff --check：passed
```

测试均为本地 fixture/mock；没有以这些数字背书真实上游并发授权能力。
