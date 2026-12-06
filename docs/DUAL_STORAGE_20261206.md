# 双数据库底层重构交付记录

日期：2026-12-06，Asia/Hong_Kong。版本：1.8.0。

本文件保留双数据库重构阶段的测试结果与日志指纹；后续根修及 Git 基线验收见
[提交前验收记录](PRECOMMIT_REVIEW_20261206.md)。

## 当前结构

```text
五页工作台 / 高级授权面板 / 管理端
                 ↓
访问服务 / 任务用例 / 队列与网络准入
                 ↓
AccessStore / JobRecordStore / MonitorStore
                 ↓
PostgreSQL：pg.Pool + 实例锁
SQLite：专用 I/O Worker + 原生 SQL + 文件独占锁
                 ↓
私有结果目录 + 独立 AES-256-GCM 主密钥
```

保持模块化单体、一个调度实例、一个管理员。没有注册、角色、租户、计费、
Redis、双写或自动切库。业务层不判断数据库种类，不进行 SQL 字符串翻译。

## 已完成的根修

- 数据库驱动统一生命周期、事务、健康和指标接口；Schema 分开迁移。
- 唯一冲突、SQL 错误、锁繁忙不误报离线；真实连接或实例锁失联停止后台执行。
- 统一访问服务和存储层的注入时钟；过期判断不混用数据库当前时间。
- Key、设置、会话清理与审计同事务，提交后才更新内存并通知执行器。
- 新任务与凭据同事务；后续元数据仅 UPDATE，迟到写入不复活已删除任务。
- 执行身份在协议启动前登记；结果先校验，再发布到不可变运行版本。
- 完成快照提交确认且代次有效后才接纳结果；取消与提交报错并发时，
  先确认旧权威引用，再清理未接纳候选。
- 元数据提交状态未确认时保留版本和运行身份；重启只恢复已登记 run，
  不扫描未知版本。密码与 2FA 已生效结果继续保留恢复材料。
- 旧资料导入不覆盖已有目标；确认数据库未登记后清理本次失败复制。
- Docker 固定 Node 22.23.2，构建阶段不设置开发 NODE_ENV，
  容器验收检查前端确为 React 生产包。

管理端继续控制七个后台模块的 `off / key / public`、Key 权限/期限/并发、
协议与网络并发、队列和集成设置。纯浏览器工具仍公开。
Sub2API 自动巡检只属于管理员工作区；Key 使用手动上传。

## 实测

- 最终 `npm run verify` 退出码 0；7 组 TAP 测试执行共 342/342，
  0 失败、0 跳过。另含核心冒烟与参考指纹核验。
- PostgreSQL / SQLite 各完成四组浏览器验收；参考页面各 133 项断言、
  0 页面错误，覆盖 320 / 768 / 1024 / 1440 宽度。
- 架构检查：153 模块、283 本地依赖，循环、未解析导入、领域越界、
  不可达产品模块均为 0。
- 故障与发布专项：80/80，通过且无跳过。
- PostgreSQL / SQLite CLI：真实触发器注入导入失败、目标目录保护、
  管理员初始化/重置、迁移和重复导入均通过。
- Docker 镜像已构建并实际启动：非 root、只读根、断网、无宿主端口映射；
  管理员登录、Key、旧资料导入、重启持久化、第二实例锁拒绝均通过。
- 容器前端生产包检查通过；临时容器和测试数据已清理。

容量样本为 **10000 条历史、100 并发、1000 次鉴权 HTTP 列表请求**：

| 后端 | p50 | p95 | 错误 |
| --- | ---: | ---: | ---: |
| PostgreSQL | 245.60 ms | 289.71 ms | 0 |
| SQLite | 2763.52 ms | 2901.86 ms | 0 |

这是本机元数据样本，不是 OAuth 吞吐测试。SQLite 主线程事件循环 p95 为
20.48 ms；高频写入和高并发部署使用 PostgreSQL，本地轻量运行使用 SQLite。
原始指标：`CAPACITY_ADMIN_20261206.json`、`CAPACITY_SQLITE_20261206.json`。

真实日志位于项目的 `tmp/`：

- `dual-storage-verify-delivery-20261206.log`
- `dual-storage-finalization-delivery-20261206.log`
- `dual-storage-import-atomicity-final-20261206.log`
- `dual-storage-capacity-postgres-20261206.log`
- `dual-storage-capacity-sqlite-20261206.log`
- `dual-storage-docker-build-delivery-20261206.log`
- `dual-storage-docker-smoke-delivery-20261206.log`

交付日志与镜像指纹：

```text
完整门禁 SHA256
93E16232317A5B216A9ABDFC86EEA2C7900CF98D41FA63F53D293489FBB4C8B8
容器验收 SHA256
8EA0DC200FBB02477BA75F01AF73E32CB5ED66C48F7805531A5A8F0042539BFD
镜像 sub-convert:dual-storage-20261206
sha256:2cf1174b34bff382be78a6cb147d65106a3631a8c3ddd7f915db3cdd2f32f8d6
```

## 启动与数据边界

`DATABASE_DRIVER=postgres` 或 `DATABASE_DRIVER=sqlite` 在启动时选择。
SQLite 使用 `SQLITE_PATH=./data/sub-convert.sqlite`。
本地完整命令见 [部署指南](ADMIN_DEPLOYMENT.md)，存储与备份见 [存储说明](STORAGE.md)。

原 toSub2 目录、现有数据库和运行实例未迁移或重启。
数据库切换只选择后端，不自动搬迁 PostgreSQL / SQLite 数据。
所有上游由本地 fixture 模拟；未调用真实授权、短信或付费接口。
GitHub Actions 配置已更新，托管流水线未在本机冒充执行。

修改前恢复副本位于父目录：

```text
artifacts/sub-convert-before-dual-storage-20261206.zip
SHA256 CB8963B195156E2223652B0E759C30288F90733B77241B32A76ADDE4CBCAB08A
```
