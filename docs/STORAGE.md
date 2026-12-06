# 存储与运行架构

## 边界

```text
React / 五页工作台 / 管理端
             ↓
HTTP → 访问服务 / 任务用例 / 网络准入
             ↓
AccessStore / JobRecordStore / MonitorStore
             ↓
PostgreSQL 驱动             SQLite 驱动
pg.Pool + advisory lock     独立 I/O 线程 + 单连接 + 文件独占锁
```

- 业务层不执行 SQL，也不判断数据库类型。
- 共用原生标准 SQL；差异集中在 schema、驱动绑定和列值编码。
- SQLite 的 `$1` 是原生命名参数，不进行 SQL 正则转换。
- JSON、数组、布尔值、时间在存储边界归一化。
- 单次启动只使用一个后端；没有双写、静默降级、Redis 或多调度器。
- `/admin` 的模块策略、Key、并发及集成设置不随数据库改变。
- 数据库选择由启动配置负责，不提供运行时切库按钮。

## 配置

PostgreSQL：

```dotenv
DATABASE_DRIVER=postgres
DATABASE_URL=postgresql://USER:PASSWORD@HOST:PORT/DATABASE
```

SQLite：

```dotenv
DATABASE_DRIVER=sqlite
SQLITE_PATH=./data/sub-convert.sqlite
```

`DATABASE_DRIVER` 缺省为 `postgres`，未知值直接报错。SQLite 相对路径以项目根目录解析。
两者共用 `db:migrate`、`admin:init`、`admin:reset`、`db:import-legacy`。
迁移、管理员命令和应用使用相同的实例锁；执行维护命令前先停止应用。
数据库 schema 使用版本迁移，不在应用启动时偷偷修改。

## 事务与健康

- 新任务与凭据在同一事务创建；同工作区邮箱由唯一约束保证唯一。
- 元数据只能 UPDATE 已存在记录，删除后迟到写入不会复活任务。
- Key 创建、编辑、撤销、轮换与审计同事务；会话清理也在该事务内。
- 配置保存与审计同事务，提交成功后才更新内存并通知调度器与集成。
- 约束冲突、SQL 错误和暂时锁等待不代表连接失效，不污染就绪状态。
- 连接丢失、实例锁丢失或 SQLite I/O 线程退出触发后台停止，不切换备用数据库。
- `metrics()` 返回真实驱动指标；SQLite 不伪装成 PostgreSQL 连接池。
- 唯一冲突、锁繁忙、超时、存储不可用分别有统一 `ERR_DATABASE_*` 错误码；
  原驱动错误保留用于诊断。

## 凭据与恢复材料

`app_credentials` 是密码、TOTP 密钥、代理、收码 URL 和收码请求体的唯一持久来源。
新建任务时，这五项与任务记录在同一事务提交；后续更新按完整凭据对象替换，
不把缺失字段解释成“沿用旧值”。任务创建和手动输入密码都遵守此合同。

加密任务快照不再重复保存这五项。读取记录时，凭据表的空值也覆盖快照，
因此清空或删除凭据后，旧快照不会把它们恢复回来。
当前操作的 `pendingNewPassword`、`totpSetupSecret` 与 `accountSetupResult`
仍是操作绑定的恢复材料；它们不参与普通凭据回填，成功收尾按既有流程处理。
任务工厂和持久层水合入口提供完整实体；命令层不保留旧式凭据回填和读后写回。

## 模块策略与巡检

Sub2API 巡检只属于管理员工作区。实际运行条件为：
配置的 `monitorEnabled=true`，且 `sub2api_upload` 策略不为 `off`。
关闭模块会暂停定时器、清空下一次执行时间并阻止手动检查，但保留用户的启用配置；
策略重新开启后按该配置恢复，重启也遵守同一条件。

模块关闭阻止新的后台操作，不剥夺管理员查看历史结果和停止已有任务的能力。
浏览器能力、路由准入和后台定时器分别执行同一策略，不只禁用按钮。

## SQLite 的并发边界

SQLite 使用 Node 原生 `node:sqlite`，没有额外二进制驱动依赖。
同步 API 全部在一个专用 I/O 线程执行，不占用 HTTP 主线程。
单连接串行执行短事务，采用 WAL、`BEGIN IMMEDIATE` 和有界 busy timeout。
事务 callback 期间不会夹入另一个请求的查询；事务内禁止进行网络调用。

`locking_mode=EXCLUSIVE` 在短事务后持有系统文件锁，直到连接关闭。
它取代 PostgreSQL 的实例 advisory lock，不依赖 PID 文件、心跳租约或长写事务。
进程退出后系统释放锁；第二个应用实例启动明确失败。
应用运行期间，不要用另一个连接直接操作该 SQLite 文件。

后台授权并发由管理员的协议、网络、队列限额和 Key 并发共同控制。
数据库连接数不是授权并发数；SQLite 的单写入者也不是一个授权任务的限制。
高频写入或需要多个数据库客户端时选 PostgreSQL。
两种后端的容量结果分别测量，不互相套用。

## 授权结果发布

每次运行写临时文件，校验后发布到不可变版本路径。
异步文件操作不会覆盖上一次的授权结果。
执行器先保存完成快照，运行对象在等待提交期间仍指向旧结果。
提交确认且代次仍有效时，在同步段内接纳新引用；这才是完成的线性化点。
取消在文件发布或元数据等待期间到达，先保存旧引用，再清理未接纳候选。
下载和上传只读取任务指向的版本，不扫描目录寻找“最新文件”。
旧版本随任务目录统一删除，不引入多个回滚文件或发布兼容路径。
元数据写入失败后保留已发布版本，避免数据库已提交但客户端报错时删除权威文件。
执行身份在启动协议进程前落库；保存未确认时保持 finalizing，不假报 completed。
重启只按已登记的 runId 校验对应发布版本并恢复，不扫描未知目录或版本。

## 使用与备份

- 本地首次启动：安装依赖 → 选择数据库 → `secrets:init` → `db:migrate`
  → `admin:init` → `dev`；已存在的主密钥不重新生成。
- 生产启动：`build` → `start`；工作台 `/`，管理端 `/admin`。
- PostgreSQL Docker 使用 `compose.yaml`；SQLite Docker 使用 `compose.sqlite.yaml`。
  两者均先用一次性容器执行迁移和管理员初始化，再启动 app。
- SQLite 备份先停止应用，再复制数据库文件、私有任务目录及独立主密钥。
  不在运行中只复制 `.sqlite` 而遗漏 WAL。
- PostgreSQL 使用数据库备份，同时保存私有任务目录与独立主密钥。
- 切换后端不会搬迁旧数据库数据，不覆盖原数据库；旧 toSub2 文件通过显式导入命令迁移。
- 旧资料导入只复制到新目录，不覆盖已有目标。数据库写入失败且确认没有登记记录时，
  清理本次复制；提交状态未确认时保留目录并明确报错，不删除可能已被数据库引用的文件。

## 验证入口

```powershell
# 两种后端的共同合同，需要专用 PostgreSQL 测试连接。
npm run test:backends

# SQLite 独立验证，不依赖 PostgreSQL。
npm run test:sqlite

# 完整门禁：PostgreSQL 回归、共同合同、SQLite HTTP 与浏览器。
npm run verify

# 已构建镜像的离线 SQLite 容器验收，不映射宿主端口。
$env:SUB_CONVERT_DOCKER_IMAGE = "sub-convert:dual-storage-20261206"
node test/docker-sqlite-smoke.mjs
```

所有测试使用隔离 schema 或临时 SQLite 文件，上游由本地 fixture 模拟。
