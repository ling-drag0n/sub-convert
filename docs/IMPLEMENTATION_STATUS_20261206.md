# 管理端与 Key 实施记录

目标：一个管理员，按模块分发 Key，工作区隔离，PostgreSQL 唯一元数据源，可控并发。
不增加注册、角色、租户、计费、Redis、多实例调度或旧鉴权兼容入口。

## 恢复点

- 源码快照：`artifacts/sub-convert-before-admin-key-20261206.zip`，254 文件。
- SHA256：`E547A71DB89D9CA65E143F64EB3CB6836B8BEF4CC50C0E4CFB047225D50B8070`。
- 原 `toSub2-1.7.1` 不修改；现有 4400 实例不重启。

## 统一接口

- Principal：`{kind: "guest"|"key"|"admin", id, scope, modules, maxConcurrency, expiresAt, csrf}`。
- 身份由服务端 Cookie 生成，不读取 body 内 scope/owner。
- `access`：`initialize / handle / authenticate / assertWrite / require / requireAdmin /
  bootstrap / getSettings / checkScope / subscribe / close`。
- `handle(req,res,url)` 处理 auth/admin/bootstrap 路由，返回是否命中。
- `authenticate(req)` 异步，未登录返回 null；失效 Cookie 返回 401，不降级访客。
- `require(principal,module)`、`requireAdmin(principal)`、`assertWrite(req,principal)` 同步抛 HTTP 错误。
- `checkScope(scope,module)` 异步重新验证工作区权限，供调度器和撤权检查使用。
- `subscribe(listener)` 通知权限变化；回调后串行重新检查运行任务和网络操作。
- `bootstrap` 返回 `{identity, modules, limits, csrf, policyVersion, features}`；
  identity 未登录为 `{kind:"visitor"}`，不含任何全局秘密。
- `getSettings()` 返回服务端内部设置；管理员 HTTP 响应必须脱敏。
- 任务外部端口通过 `tasks.forPrincipal(principal)` 绑定工作区，内部任务实体携带 scope。
- Studio `handle(req,res,url,principal)`；所有凭据查找和 challenge/recovery 绑定 scope。

数据库约定（SQL 由 storage 负责）：

```text
schema_migrations(version integer primary key)
app_admin(id text primary key, username text unique, password_hash text)
access_keys(id text primary key, name text, token_hash text unique, prefix text,
  modules text[], enabled boolean, revoked boolean, expires_at timestamptz,
  max_concurrency integer, revision integer, created_at timestamptz)
app_sessions(token_hash text primary key, kind text, subject_id text, scope text,
  csrf text, expires_at timestamptz, key_revision integer)
app_settings(id integer primary key, data jsonb, secret text, version integer)
app_credentials(scope text, email text, sealed text, primary key(scope,email))
app_jobs(id text primary key, scope text, email text, status text,
  created_at timestamptz, updated_at timestamptz, payload text,
  view jsonb, selection jsonb, unique(scope,email))
app_audit(id bigserial primary key, at timestamptz, action text, detail jsonb)
```

- DB：`createDatabase({connectionString,onUnavailable})` → `start/query/transaction/close/healthy/pool`。
- 密文：`createSecretBox(key)` → `seal(value,aad)` / `open(sealed,aad)`，value 为 JSON 值。
- 主密钥：`loadMasterKey({env})` 从文件或测试注入读取 32 字节。
- 新任务持久层：`createDatabaseJobPersistence({jobs,repository,database,secrets,input,...})`。
- 持久层保留 `saveMetadata(job) / sync() / close()`；
  凭据明确 `loadCredentials(email,scope) / saveCredentials(email,value,scope) /
  deleteCredentials(email,scope)`。
- 持久层新增 `get(id,scope) / find(email,scope) / query(scope,page,emails) /
  selection(scope,cursor,emails) / remove(ids,scope) / restore()`。
- query 只读取公共投影与 pagination/stats/filter，不读取加密任务快照、不返回全量 selection；
  selection 每页最多 200，返回 `{selection,nextCursor}`。
- job 序列化排除 child/promise/controller/client 等运行时对象，敏感快照加密；
  视图不含源密码、TOTP、平台密钥。
- restore 仅恢复数据库登记的 queued/非终态，不扫描未知目录；历史按页读取。

## 验收记录

2026-12-06（Asia/Hong_Kong）已完成最终串行验收。
所有数据库测试显式配置专用 `SUB_CONVERT_TEST_DATABASE_URL`，
使用随机 schema 和 mock 上游，不接触生产资料。

### 已交付范围

- `/admin`：单管理员登录、七模块策略、Key 创建/编辑/启停/撤销/轮换、
  资源限制、集成设置、全局任务与精简审计。
- Key：模块、有效期、并发；默认有效期 30 天，可显式留空长期有效。
  一个 Key 一个共享工作区，不同 Key/访客隔离。
- 浏览器本地转换、拆分、导出与 TOTP 始终开放，不创建后台访客会话。
  只有访问后台能力时才按策略建立会话。
- PostgreSQL 唯一元数据源，敏感记录 AES-256-GCM 加密；
  历史按页查询，内存只保留队列和运行实体。
- 全局协议池、短网络池与工作区并发共同准入；失效、撤销、轮换、
  模块关闭取消相关后台工作。降低并发只限制新准入。
- 无注册、角色、租户、计费、Redis、多实例调度和旧共享 token 门禁。
  Sub2API 自动巡检明确只处理管理员工作区；Key 使用手动上传。

### 最终完整门禁（管理端初版基线）

主代理执行 `npm run verify`，退出码 **0**。
完整日志：`tmp/admin-final-verify.log`。

最终 Review 修复后的最新门禁和缺陷证据见
[FINAL_REVIEW_20261206.md](FINAL_REVIEW_20261206.md) 与
`tmp/final-review-verify-final.log`；本节保留为管理端初版基线，不覆盖历史证据。

| 检查 | 实际结果 |
| --- | --- |
| `check:architecture` | 141 模块、261 依赖；循环、导入、领域越界、不可达模块均 0 |
| `check:bootstrap` | 通过 |
| `test:access` | 30/30，0 跳过 |
| `test:database` | 10/10，0 跳过 |
| `check:studio` | 106/106，0 跳过 |
| `check:refactor` | 108/108，0 跳过 |
| `check` | 全部语法检查与 mock smoke 通过 |
| `build`、`test:production` | 构建通过；生产入口 6/6，0 跳过 |
| `test:ui` | 五页、设置、任务操作、管理端浏览器全部通过 |
| `reference:verify` | 参考快照与产品样式指纹通过 |

已移除重复转发的旧 `test/console-access.mjs` 门禁包装；
权限测试由 `test:access` 直接运行，不维护或重复执行两套入口。

浏览器证据：

- 五页工作台：133 项断言，0 个页面错误，
  320 / 768 / 1024 / 1440 四种宽度。
- 管理端：登录、秘密保存/清除、取消修改、取消等待与迟到响应、
  Key 编辑/启停/轮换/撤销、A→B→A 工作区切换与选择清空、
  本地输入保留、任务、重启恢复及四种宽度；
  已撤销与已停用使用不同状态文案。
- 高级面板：501 条跨页选择、分片下载、失败保留、上传范围、
  日志顺序和弹窗键盘操作。
- 截图：`docs/screenshots/admin-dashboard.png`、
  `admin-settings.png`、`admin-keys.png`、`admin-320.png`、
  `admin-1440.png`；全部为虚构测试资料。

### 本轮收口的一致性问题

1. 真实应用 fixture 采用与生产相同的数据库生命周期。
   用 `pg_terminate_backend` 终止 advisory lock 连接，确认后台停止，
   业务和 ready 返回 503，live 与静态页面仍为 200；
   旁路数据库查询恢复不会让应用自行恢复执行权。
2. 历史 get/find 是纯读；辅助结果恢复只在启动执行，严格绑定
   版本、邮箱、scope 和 operation，新密码还必须匹配 pending 密码。
   凭据与操作快照持久化后才清除恢复文件。
3. 删除与迟到 retry/relogin 的交错已根治：
   修改/删除在邮箱锁内重新读取当前实体；
   新任务只能由创建事务 INSERT，元数据只 UPDATE 同一 id/scope，
   缺失返回 404。不存在通过 UPSERT 复活已删任务的路径。
   `test/job-deletion-races.mjs` 真实 PostgreSQL 3/3 通过，
   已加入完整门禁；日志为 `tmp/admin-deletion-final.log`。
4. Sub2API 后台请求进入统一网络池；身份切换会取消完整响应体，
   包括已经收到响应头的 NDJSON。旧 Key 失效不会自动降级为访客。

### 容量实测

完整门禁结束后单独运行 `node test/database-capacity.mjs`，退出码 **0**。
结果：`docs/CAPACITY_ADMIN_20261206.json`；
原始输出：`tmp/admin-capacity-final.log`。

```text
时间：2026-12-06 07:50:07，Asia/Hong_Kong
历史任务：10,000
带会话鉴权 HTTP 列表请求：1,000
客户端并发：100
P50：242.20 ms
P95：307.81 ms
总耗时：2,566.37 ms
错误：0
最大响应：4,948 bytes
应用连接池上限/峰值：10 / 10（含 1 条 advisory lock 专用连接）
最大排队连接请求：91
```

统计来自应用自身 `getState().databasePool`，不是 fixture 的旁路观察池。
该结果只描述当前机器上的元数据 HTTP 访问，不代表真实 OAuth、短信或上游吞吐。

### 最终 Linux 容器与原版完整性

- 独立 Compose 项目最终 build/recreate 均退出码 0；
  live、ready、`/`、`/admin` 均返回 200。
- 已存管理员、Key、模块矩阵、并发和加密集成设置在重建后保留；
  API 不回显秘密。容器 `uid=1000(node)`，RootFS 只读。
- 最终镜像：
  `sha256:a956acd7903a9d9f37d99dfb995d11e3bde04db429d5fc7c460d262389303551`。
- 隔离预览仍运行于 `http://127.0.0.1:45187`；
  早期 `57862` 开发预览已停止，未操作原有宿主 `4400` 服务。
- 原版实际源码目录 `../toSub2-1.7.1/toSub2-1.7.1` 中的 45 个文件，
  已逐文件 SHA256 对照原 ZIP：0 修改、0 缺失、0 额外文件。
- 实施前恢复 ZIP 的 SHA256 再次核验与本文记录完全一致。

本轮未执行真实 OAuth、真实账号、真实短信或真实 Sub2API 上游联调。
本地启动与部署步骤见 `docs/ADMIN_DEPLOYMENT.md`。
