# Git 基线提交前验收

日期：2026-12-06，Asia/Hong_Kong。版本：1.8.0。

## 结论与范围

对底层存储、事务、恢复、结果发布、撤权、并发准入、前后端能力及管理端
进行复核，并修复本轮实际发现的问题。最终完整门禁退出码为 0；
当前复核范围内没有剩余的可确认 P1/P2 阻断问题。

保持精简模块化单体：浏览器工作台和管理端通过同源 HTTP 接入应用用例；
领域规则与语义存储分离，PostgreSQL/SQLite 差异仅在驱动和 schema 边界。
仍是一个管理员、七个后台模块、一个调度实例，没有增加角色、租户、
Redis、消息队列、双写、静默降级或运行时切库。

当前运行与备份合同见 [STORAGE.md](STORAGE.md)。

## 本轮修复

### 1. 凭据唯一来源与完整替换

- `database-job-persistence.mjs:311,431`：密码、TOTP、代理、收码 URL 和
  请求体只由 `app_credentials` 提供；加密任务快照不重复保存这五项。
- 凭据表的空值也覆盖旧快照，清空凭据后旧值不会复活。
- `job-factory.mjs:162`：任务创建事务同时保存完整的五类凭据。
- `job-commands.mjs:218`：手动输入密码时保留其他凭据字段。
- 删除旧 `reloadCredentials()` 和读后写回逻辑。任务工厂与持久化水合入口
  已提供完整实体，命令层不再叠加旧文件存储时代的回填。
- 保留当前操作绑定的密码/2FA 恢复材料，不递归删除恢复结果中的敏感字段。

回归覆盖旧快照与最新凭据不一致、部分字段替换、全部清空、创建事务、
手动密码输入和重新登录不产生多余凭据读写。

### 2. Sub2API 模块关闭时真正暂停巡检

- `application.mjs:143`：实际启用条件是
  `monitorEnabled === true && policies.sub2api_upload !== "off"`。
- 启用和手动检查都经过后端模块准入；关闭巡检仍允许管理员执行。
- 策略关闭时保留用户的启用配置，但停止定时器、清空 `nextCheckAt`。
  重启保持暂停，策略重新开启后按配置恢复。
- 浏览器能力和管理员标签同步反映这一合同。
- 管理员历史导出和停止任务是收尾能力，不因禁止新操作而被剥夺。

`test/monitor-policy.mjs` 分别用真实 PostgreSQL 和 SQLite、HTTP 和本地
fetch fixture 验证；策略关闭期间没有上游请求。

### 3. 管理端重复保存时的旧成功提示

完整回归发现：第二次保存发出时仍显示第一次的成功提示，原浏览器测试
因此提前读取了旧配置。确定性红测延迟第二次 PATCH，证实在请求未完成时，
旧“系统设置已保存”仍然可见。

- `web/src/admin-console.jsx:501`：保存开始先清除旧提示，收到有效代次的
  成功响应后再显示成功；保留原有取消与过期响应处理。
- `test/admin-ui-browser.mjs:44`：预先等待本次真实 PATCH 的 200 响应，
  再等按钮恢复、核对成功提示，并通过 GET 检查七项实际策略。
- 延迟测试只暂停 `route.continue()`，不伪造保存成功、不增加重试，
  不用固定 sleep 掩盖时序。

修复后 PostgreSQL、SQLite 管理端专项及完整门禁中的同一流程均通过。

## 最终验证

环境：Windows、Node.js v22.23.2；PostgreSQL 使用专用测试数据库和隔离
schema，SQLite 使用临时独立文件。外部协议与服务由本地 fixture 模拟。

```powershell
# 已配置专用 SUB_CONVERT_TEST_DATABASE_URL
npm run verify

$env:SUB_CONVERT_DOCKER_IMAGE = "sub-convert:precommit-final-20261206"
node test/docker-sqlite-smoke.mjs
```

最终全量日志：`tmp/precommit-verify-commitable-20261206.log`，退出码 0。

| TAP 分组 | 通过 |
| --- | ---: |
| test:access | 32 |
| test:database | 31 |
| test:backends | 29 |
| check:studio | 113 |
| check:refactor | 116 |
| test:production | 6 |
| test:sqlite 的存储/HTTP/生产用例 | 24 |
| 合计 | 351 |

7 组 TAP 合计 351 通过，0 失败、0 跳过、0 取消。另有：

- 架构检查：153 模块、283 本地依赖；循环、未解析导入、无效命名导入、
  领域越界和不可达产品模块均为 0。
- 初始化、协议/凭据/短信/锁/恢复冒烟、前端构建和参考资源指纹全部通过。
- 七模块 × 三策略 × 多身份的真实 HTTP 准入矩阵，86 项断言通过。
- PostgreSQL/SQLite 各执行四组浏览器流程；参考工作台各 133 项断言，
  0 页面错误，覆盖 320/768/1024/1440 宽度。
- 本轮凭据与巡检专项：45 通过，0 失败、0 跳过。
- Docker：迁移、管理员初始化、旧资料重复导入、登录、Key、重启持久化、
  第二实例拒绝和 React 生产包检查全部通过。
- 容器使用非 root、只读根、断网和无宿主端口映射；临时容器及数据已清理。

### 证据指纹

日志保留在本地 `tmp/`，不把测试输出和运行数据纳入 Git。

```text
最终完整门禁 SHA256
B2181C8399BDA34D553D5D608155A43DC638D2557F8E245DDA438C75F4E2302C

凭据/巡检专项 SHA256
F78B4AA94F0BBC554D44E2ABB5D1D43E5958C25153C5BB957890CAC9B9855279

管理端旧成功提示红测 SHA256
296A9DD93BF1CCC0A7E95DB72237406579EC0CA8C70364016CF3BBFAFCB425C2

最终容器验收 SHA256
80E08BF958865243190B98FA22ABCB531ADD1AD6BB461BB715BE7B82D511744F

镜像 sub-convert:precommit-final-20261206
sha256:18528aedc53e08f2e8c6847a4e598d2fd5f561d2b97359464068e6a6ede26294
```

`precommit-verify-20261206.log` 保留邮件凭据漏传的失败；
`precommit-verify-release-20261206.log` 保留管理端提前读取旧配置的失败。
这些失败记录不作为最终通过证据，也不替换最终日志。

## 并发与容量口径

- `shared/access-contract.mjs:16`：默认协议 20、短网络 20、全局队列 1000、
  单 Key 队列 100、访客队列 5、访客并发 1；Key 默认并发 2。
  管理端可调整全局资源及每 Key 并发。
- scope 内协议与短网络共同计数，队列预留防止并发入队越界；
  网络准入的在途预留数上限为 100。
- 同邮箱执行互斥；取消和撤权先失效运行代次，再等锁内持久化与清理。
  HTTP 成功响应表示取消或删除已经持久化。
- PostgreSQL 默认连接池 10，其中一条专用于实例锁；SQLite 单 I/O Worker
  串行短事务。两种后端都限制一个应用调度实例，不支持直接水平增加调度器。

沿用本日相同列表 SQL 链路的独立容量样本，本轮未重新执行容量压测：

| 后端 | 历史任务 / 并发 / 请求 | p95 | 错误 |
| --- | --- | ---: | ---: |
| PostgreSQL | 10000 / 100 / 1000 | 289.71 ms | 0 |
| SQLite | 10000 / 100 / 1000 | 2901.86 ms | 0 |

原始数据是 `CAPACITY_ADMIN_20261206.json` 和 `CAPACITY_SQLITE_20261206.json`。
这些数值只描述鉴权元数据列表，不代表 OAuth、短信或付费上游吞吐。
高频写入选择 PostgreSQL；本地轻量单实例可使用 SQLite。

## Git 与数据边界

- Git 仓库仅位于 `sub-convert`，分支 `main`；保存完整源码和配置模板，
  不改原 toSub2 目录、不推送远端。
- `.env`、主密钥、数据库、任务目录、日志、依赖、构建产物和生成截图均忽略。
  `.env.example` 与 `.env.sqlite.example` 明确纳入版本控制。
- `.gitattributes` 统一文本 LF；参考快照与产品原样式按精确字节保留，
  避免 Windows 自动换行破坏指纹。
- 未调用真实 OAuth、真实短信、真实付费或生产 Sub2API。
  宿主 4400/45187 的原有实例未重启或替换，现有数据库未迁移或清空。

此前底层重构前的备份仍保留在父目录：
`artifacts/sub-convert-before-dual-storage-20261206.zip`。

```text
备份 SHA256
CB8963B195156E2223652B0E759C30288F90733B77241B32A76ADDE4CBCAB08A
```
