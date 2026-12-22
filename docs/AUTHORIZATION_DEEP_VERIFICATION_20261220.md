# 授权底层深度复核与修复（2026-12-20）

## 当前结论

新 RT 授权已改为独立 OAuth 入口。WEB Session 登录和已有 RT 刷新各自保留独立入口。
本地协议回归和真实 CLI 并发测试可以验证状态隔离、超时、互斥和输出一致性；
未执行真实账号批量登录，未测定上游的稳定并发容量。

修改保留在工作区，未发布镜像、未部署服务器、未重启生产服务。
参考项目只读，没有移植安全挑战算法。

后续用户反馈暴露了“自动 TOTP 后邮箱输入状态被旧日志覆盖”的控制台缺陷。
该浏览器交互不在下述早期 CLI 并发验收范围内；本轮复现、修复和浏览器验收见
`docs/AUTH_INTERACTION_FIX_20261220.md`。

## 流程修复

```text
新 AUTH RT
  OAuth authorize + 独立 state/PKCE
    → 同一认证事务中的邮箱、密码、MFA
    → 必要的账号、手机号和 workspace 选择
    → 回调目标/state 校验 → authorization_code 换票
    → 校验邮箱及真实账号 ID → 保存 OAuth 凭据

新 WEB
  ChatGPT NextAuth 初始化 → Web 登录/回调
    → /api/auth/session → 保存原始 Session、Cookie、AT

已有 RT
  原 OAuth 凭据 → 刷新锁 → grant_type=refresh_token
    → 校验结果身份 → 检查输出版本 → 原子保存
```

参考项目的 `account_flow/oauth.py:1005-1019` 和
`vendor/codex_oauth/oauth.py:1452-1455` 使用独立 OAuth bootstrap。
本项目此前先完成 Web 登录，再启动第二段 OAuth，形成了额外依赖。
本轮移除了该前置条件；新 AUTH 不再请求 ChatGPT 的
`/api/auth/providers`、`/api/auth/csrf`、`/api/auth/signin/openai`。

实现入口为 `src/protocol-login.mjs` 的 `run`、`runCodexOauth`、
`authenticateLoginPage`、`completeCodexAuthorization` 和 `resumeCodexOauth`。
这些本地状态转换通过测试，不代表未公开的上游接口合同已获官方确认。

### 认证与恢复边界

- 初始邮箱页或 identify 后的 MFA 不会因为配置了密码而重放密码。
- OAuth 直接返回 callback、workspace 或手机号步骤时，继续当前事务。
- `oauth_auth` checkpoint 保存 Cookie、设备 ID、state、PKCE 和当前认证步骤；
  不保存提交的密码、邮箱验证码或 TOTP。
- 发出首个 `/oauth/authorize` 前先保存 `oauth_authorizing`，授权进程在该边界
  崩溃后可复用同一 state/PKCE 继续，而不是回到 Web 登录前缀。
- 恢复 `oauth_auth` 不重新发起 authorize，不重复执行已完成的 identify。
- 新 checkpoint 绑定 OAuth client 和 redirect URI；与任务邮箱、空间、
  Auth/Web base 不匹配时保留原文件并失败。
- 换票前把 `callback_ready` 降级为 `oauth_ready`，移除一次性 code。
  换票或落盘失败后获取新 code；OAuth 结果发布后立即清除 checkpoint。
- 配置的 callback 在导航边界截获，支持自定义路径/主机；
  随后严格验证完整 redirect URI 和 state，不向 callback 地址发送携带 code 的 GET。
- 请求 workspace ID 与上游确认的 workspace ID 分开保存；
  Session-only 不把请求意图冒充已确认身份。
- 损坏、版本不支持、身份不匹配的 checkpoint 保留；
  不同运行环境的旧文件以 `.incompatible-UUID.json` 归档。

### WEB Session

`src/web-session-cookies.mjs` 修复了只认完整 Cookie 名的错误：
有效的 `.0/.1/...` 分片可被识别，同时检查域、路径、Secure、有效期和连续索引。
缺片、空片及其他域的同名 Cookie 不作为已登录证据。

## RT 并发与网络故障

`src/oauth-refresh-lock.mjs` 对同一 endpoint/client/RT，以及同一源/目标路径，
使用原子目录锁。CLI 与 Studio 使用相同锁协议。
锁文件不保存 RT 原文。

- 同 RT 同时刷新：只有一个请求进入网络，其余返回
  `OAUTH_REFRESH_IN_PROGRESS`。
- 不同 RT、不同输出可以并行；不同 RT 写同一输出也互斥。
- 请求结果不确定时保留 `outcome_unknown`，返回
  `OAUTH_REFRESH_OUTCOME_UNKNOWN`，避免自动重放可能已被消费的旧 RT。
- 明确的 native DNS/连接建立错误释放锁；
  超时、连接中断和不确定的代理错误保守保留未知状态。
- cleanup 失败附加到主错误，不覆盖原始网络或认证错误。
- 写入前重新检查源和目标，阻止不协作写入后的迟到覆盖。

`src/oauth-token-request.mjs` 为授权码换票和 CLI RT 刷新统一提供
AbortController deadline，超时覆盖响应体读取，并关闭传输层自动重放 POST。

锁只协调使用同一文件系统锁目录的进程。Dockerfile 和生产 Compose 配置为
`/var/lib/sub-convert/oauth-refresh-locks`，随 app-data 保存。
独立容器或服务器只有共享同一锁目录才能共享该保护；这里没有分布式共识保证。
成功刷新后应继续使用最新输出；锁不保证一份旧 RT 的副本在未来顺序重用仍然有效。

`outcome_unknown` 表示请求可能已消费 RT。应重新完成授权取得新凭据，
不要用删除未知状态锁的方式自动重试旧 RT。

## 运行时与并发容量

- Python 解释器探测 single-flight；明确配置失败时不随意切换解释器。
- Python 探测超时先终止进程，最多再等待 1 秒确认 close，记录
  `cleanupVerified`。
- TLS 启动和关闭均有 deadline；迟到 resolver 不会在关闭后启动 worker。
- worker 错误保留 `operation/exceptionType/errno/systemCode/retryable`，
  日志通过白名单脱敏。
- Linux 按进程组清理异常、取消及超时任务。
- Windows root 已退出时明确记录后代清理未验证；
  不把无效 taskkill 的失败误报为正常关闭失败，也不宣称完整后代已回收。

资源准入使用 CPU、内存、PID 和配置上限的最小值。
实测只读挂载当前工作区的 Linux 容器：

```text
CPU=2，memory=1536 MiB，pids_limit=256，configuredLimit=20
CPU 槽=4，memory 槽=7，PID 槽=10
effectiveLimit=min(20,64,4,7,10)=4
```

因此生产默认配置下的有效协议槽是 4，配置 20 不等于实际同时启动 20。
容量降低时等待，不终止已有任务；资源释放后恢复准入。
详见 `docs/PROTOCOL_CAPACITY.md`。

## 验证记录与适用范围

本轮所有账号、令牌和回调均为 localhost fixture。
没有通过真实登录测试上游安全验证或批量授权。

最新独立 OAuth 代码在断网 Linux Docker 中的混合 CLI 实测：

```json
{
  "tasks": 24,
  "concurrency_limit": 8,
  "actual_active_peak": 8,
  "wall_clock_ms": 4414,
  "p50_ms": 1314,
  "p95_ms": 2002,
  "errors": 0
}
```

测试文件 `test/protocol-concurrency.mjs` 同时验证账号、Cookie、
state、code、输出路径隔离，以及三种模式的实际 HTTP 请求边界。
它直接启动 CLI，未经过控制台的容量准入，也未启用真实 Python/curl_cffi 网络。
因此峰值 8 不能解释成默认生产配置放行 8，或真实上游能稳定授权 8。

本机 Windows 收口验证还包括：

```text
npm run check
  console smoke / protocol smoke / password-MFA-workspace /
  auth-preference 48 场景 / workspace：通过

node --test test/process-tree.mjs test/protocol-runner.mjs
  test/process-tree + protocol-runner：通过

npm run build
  Vite production build：通过
```

前端构建仍提示主 bundle 超过 500 kB；这只影响首屏拆包优化，
不影响当前授权状态机和协议回归。

独立 OAuth 改造前，断网 Linux Docker 中同类 24/8 测试耗时 8415ms，
零错误。两轮负载和主机竞争不同，不以该差值宣称固定的性能提升比例。

本机 Docker 引擎曾短暂返回：

```text
dockerDesktopLinuxEngine/_ping → HTTP 500
dockerDesktopLinuxEngine/v1.47/version → HTTP 500
```

没有重启 Docker 引擎或操作其他容器。引擎恢复后完成最终 Linux 验收：

```text
第一组：node:22.23.2-bookworm-slim
  20 个文件，199 tests，199 passed，0 failed，0 skipped
  包含 Linux 真实 SIGABRT 进程组清理、直达 OAuth、WEB、
  RT 竞态与慢响应、容量/队列、24/8 混合 CLI 并发
  duration_ms=31799.887725

第二组：dragon730/sub-convert:1.8.0-20261219-r1
  只使用其中的 Node/Python/curl_cffi 运行环境，
  /app 只读绑定最新工作区，不使用旧镜像内的应用源码
  Python=3.11.2，curl_cffi=0.15.0
  6 个文件，38 tests，38 passed，0 failed，0 skipped
  包含完整协议、48 个认证偏好模拟场景、密码/MFA/workspace、
  非 native TLS Worker 与 Studio network
  duration_ms=73366.07203
```

两组合计 237 项测试通过。所有容器均 `--network none --init`，
`--cpus 2 --memory 1536m --pids-limit 256`，工作区只读挂载。
第二组的旧镜像仅是依赖载体，不表示新代码已打包或部署到该镜像标签。

最初把完整协议测试放进纯 Node 镜像时，确实因没有 Python 失败；
安全停止 fixture 又因默认 checkpoint 落在只读 `/app/tmp` 提前失败。
后者已把所有 fixture 输出改到临时目录；前者通过正确的依赖镜像完成补验。
这些失败记录没有算入最终通过数。

可复现命令：

```powershell
npm run test:auth-transaction
npm run test:protocol-concurrency
node --test --test-concurrency=1 --test-timeout=60000 test/protocol-smoke.mjs test/auth-preference-protocol.mjs test/password-mfa-workspace-smoke.mjs test/workspace-protocol.mjs
node --test --test-concurrency=1 --test-timeout=60000 test/python-runtime.mjs test/tls-lifecycle.mjs test/runtime-diagnostics.mjs test/process-tree.mjs test/process-model-linux.mjs test/protocol-runner.mjs test/console-execution.mjs test/proxy-transport.mjs test/protocol-capacity.mjs test/job-queue-capacity.mjs test/console-capacity.mjs test/upstream-verification.mjs
node scripts/check-architecture.mjs
git diff --check
```

容器运行前缀（PowerShell）：

```powershell
docker run --rm --init --pull never --network none `
  --pids-limit 256 --memory 1536m --cpus 2 --ulimit core=0 `
  --mount 'type=bind,source=D:\github-project\gpt授权工具\sub-convert,target=/app,readonly' `
  --workdir /app --entrypoint node node:22.23.2-bookworm-slim `
  --test --test-concurrency=1 --test-timeout=60000 `
  test/oauth-direct-protocol.mjs test/protocol-concurrency.mjs `
  test/process-model-linux.mjs
```

## 原始故障仍有哪些未知

原始日志只能定位到 Web 登录中准备认证请求头的运行时调用，
发生在后续 `POST /api/accounts/authorize/continue` 之前。
没有证据将该 `BlockingIOError: [Errno 11]` 唯一归因于 OAuth 参数、
进程、线程、管道、curl 或文件描述符。
原始服务器上的 `SIGABRT` 根因也未现场复现。

本轮修复了可复现的竞态、超时、恢复和生命周期缺陷，
保留了定位此类故障的脱敏诊断；不把这些修复等同于已经查明故障机根因。
