# 当前架构：精简管理端与 Key

日期：2026-12-06，Asia/Hong_Kong。版本：1.8.0。

## 结构

```text
同源浏览器
├─ 五页工具：本地转换、拆分、导出、TOTP
├─ 高级授权面板：当前工作区任务
└─ /admin：一个管理员、模块策略、Key、集成与资源设置
                         │ Cookie + CSRF
Node.js ESM 模块化单体
├─ access：会话、模块策略、短网络准入
├─ HTTP：合同与身份转换
├─ application：任务用例、队列、邮箱互斥、执行器、巡检
├─ domain：状态、操作资格、脱敏公共投影、配置规则
└─ infrastructure：语义存储、PostgreSQL/SQLite、AES-GCM、文件、协议进程
                         │
所选数据库 + 私有任务目录 + 独立主密钥文件
```

没有注册、角色、租户、计费、Redis、消息队列或微服务。
当前是单调度实例，不是多 Worker 系统。

## 唯一状态源

- 所选 PostgreSQL 或 SQLite 保存管理员、Key、会话、模块策略、集成、任务元数据、
  工作区凭据和精简审计。
- 内存 Map 只保留排队/运行任务、子进程和在途请求；终态任务从 Map 移出。
- 历史列表每页 20 条，SQL 只取公共投影；不解密快照，不携带全量选择索引。
- 跨页选择只缓存浏览器实际访问过的页；导入全部完成结果时显式调用
  selection 游标接口，每页最多 200 条。
- OAuth 文件与登录检查点保留在私有任务目录，不通过静态服务公开。
  启动只恢复数据库登记的任务，不扫描未知目录自动导入。
- AES-256-GCM 加密任务敏感快照、凭据和集成；AAD 绑定记录/工作区，
  独立主密钥不存入数据库，也不继承给协议进程。

生产持久层不再保留旧 `job-meta.json` 扫描、系统凭据双写或共享 token。
DPAPI/Keychain 只供显式旧资料导入工具使用。

## 身份与模块

固定七个模块在 `shared/access-contract.mjs` 定义：
`authorization`、`token_refresh`、`probe`、`online_mfa`、
`account_setup`、`sms`、`sub2api_upload`。

- 全局策略只有 `off / key / public`；`off` 对管理员执行操作也生效。
- 一个 Key 一个共享工作区；两个 Key、两个访客即使邮箱相同也不共享记录。
- 身份与 scope 来自服务端会话，不接受正文自填 scope。
- Key 明文仅创建/轮换时返回，数据库保存摘要。
- 会话失效保持失效；用户显式退出后才回到访客。
- 切换身份取消完整后台响应体，包括 NDJSON，清空后台选择和任务缓存；
  已导入的纯前端资料不清空。
- 有效会话可以读取自己的历史结果；模块关闭不删除历史。
  Key 本身失效后停止后台资料访问。

密码与 2FA 的新操作结果通过独立接口返回，校验工作区和操作代次；
不放入普通列表或日志。结果文件必须匹配版本、邮箱、scope、operation，
密码还必须等于本操作生成的 pending 密码。

## 事务、并发与取消

1. 新任务和加密凭据在同一短 SQL 事务中提交，提交前不启动协议进程。
2. 全局协议池默认 20，短网络池默认 20；管理员可分别调整。
3. 每 Key 默认并发 2，访客默认 1；同工作区协议与短网络共同计数。
4. 全局队列默认 1000，单 Key 100，访客 5；有界预留阻止并发入队超限。
5. FIFO 调度跳过达到工作区限额或邮箱正忙的任务，避免队首阻塞。
6. 同邮箱跨工作区上游协议执行串行，资料仍按工作区分别保存。
7. 降并发仅暂停新准入；停用、撤销、到期、轮换或模块关闭取消关联工作。
8. 子进程确认退出后释放资源；旧 run/operation 不回写新状态。

Sub2API 全局巡检只处理管理员工作区；普通 Key 仅手动上传自己的结果。
手动和后台 Sub2API 请求都进入统一网络池，不重复计槽。

PostgreSQL 池上限 10，其中一个 client 专用于 advisory lock；
查询连接获取默认 2 秒、SQL 执行默认 5 秒。SQLite 使用专用 I/O 线程和
单连接，WAL、短事务与 5 秒 busy timeout；不会在 HTTP 主线程执行同步数据库调用。
不在等待 OAuth、验证码或外部网络时持有 SQL 事务。
访问服务与加密任务持久化只依赖语义存储，不执行 SQL，不判断数据库种类。
Key、配置及其审计同事务提交，提交后才发布内存变化与通知。

## 故障与恢复

- PostgreSQL 同一 schema 只有一个实例持有 advisory lock；
  SQLite 通过原生 EXCLUSIVE 文件锁限制单实例，第二实例启动失败。
- 锁连接丢失进入 fail-stop：停止后台准入、协议、网络与巡检。
  live 仍返回 200，ready 和业务接口返回 503，静态本地工具仍可用。
- 数据库恢复不自动重新取得执行权，需要重启应用。
- 辅助结果恢复只发生在启动阶段；普通 get/find 是纯读，
  不在读取历史任务时写入状态或恢复文件。
- 新任务只通过创建事务 INSERT；后续元数据只 UPDATE 同一 id/scope，
  记录已删除时返回 404，不允许迟到写入重新创建任务。
- 修改和删除在邮箱锁内重新取得当前实体；历史快照没有直接写入权。
- 删除期间在 Map 保留 tombstone，先删权威 SQL 记录，再删私有目录。
- 新密码/2FA 先保存凭据与操作快照，成功后才删除恢复文件。
- 授权结果采用不可变运行版本；异步文件发布不会覆盖旧结果，只有有效代次能更新权威引用。
- 唯一约束、SQL 错误和暂时锁繁忙不会把健康数据库误标为离线。

## 关键入口

- `src/console/application.mjs`：资源组合、启动与关闭。
- `src/access/service.mjs`：会话、权限、Key、唯一设置合同。
- `src/access/network-admission.mjs`：可取消网络许可。
- `src/console/application/job-service.mjs`：工作区任务用例。
- `src/console/application/job-queue.mjs`：有界 FIFO 准入。
- `src/console/infrastructure/database-job-persistence.mjs`：加密快照与恢复。
- `src/console/infrastructure/access-store.mjs`：访问域 SQL 与事务。
- `src/console/infrastructure/job-record-store.mjs`：任务、凭据、分页 SQL。
- `src/console/infrastructure/database.mjs`：后端选择与配置。
- `web/src/api/console-client.mjs`：共享身份、CSRF、请求代次。
- `web/src/admin-console.jsx`：管理员界面，不引入新前端框架。

双数据库运行与维护见 [存储说明](STORAGE.md)；
管理端初始验收见 [实施记录](IMPLEMENTATION_STATUS_20261206.md)；
最终根修与 Git 基线验收见 [提交前复核](PRECOMMIT_REVIEW_20261206.md)；
启动、备份和旧资料导入见 [部署指南](ADMIN_DEPLOYMENT.md)。
