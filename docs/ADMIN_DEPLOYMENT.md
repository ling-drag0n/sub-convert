# 管理端与 Key 部署

## 运行边界

- 一个 Node 应用调度实例 + 选定的 PostgreSQL 或 SQLite。
- 所选数据库是账号、Key、会话、策略、任务元数据和加密凭据的唯一状态源。
- 任务结果、登录检查点仍放在应用数据卷，数据库只保存受保护的引用和归属。
- 不在公网暴露 PostgreSQL 端口；应用前面使用 HTTPS 反向代理。
- 应用主密钥单独备份，不能随数据库或镜像重建丢失。

## Windows 本地 SQLite

Node.js 22.23.2+、Python 3.9+ 即可，不需要数据库容器：

```powershell
npm ci
python -m pip install -r requirements.txt
$env:DATABASE_DRIVER = "sqlite"
$env:SQLITE_PATH = "$PWD\data\sub-convert.sqlite"
$env:SUB_CONVERT_MASTER_KEY_FILE = "$PWD\secrets\master-key"
npm run secrets:init
npm run db:migrate
"替换为至少12字符的管理员密码" |
  npm run admin:init -- --username admin --password-stdin
npm run dev
```

已有主密钥时复用它，不重复执行 `secrets:init`。
持久配置参考 `.env.sqlite.example`；SQLite 文件路径相对项目根目录解析。
维护命令与应用使用同一实例锁；迁移或重置管理员前停止应用。
切换数据库不会搬迁已有数据。完整存储边界与备份见 [存储说明](STORAGE.md)。

## Windows 本地 PostgreSQL

1. 安装 Node.js 22.23.2+、Docker Desktop 和 Python 3.9+。
2. 安装本地依赖：

   ```powershell
   npm ci
   python -m pip install -r requirements.txt
   ```

3. 启动隔离 PostgreSQL（不会占用本机 5432）：

   ```powershell
   docker compose -f compose.dev.yaml up -d db
   ```

4. 设置 PowerShell 环境：

   ```powershell
   $env:DATABASE_DRIVER = "postgres"
   $env:DATABASE_URL = "postgres://sub_convert:sub_convert_dev_only@127.0.0.1:55439/sub_convert_dev"
   $env:SUB_CONVERT_MASTER_KEY_FILE = "$PWD\secrets\master-key"
   npm run secrets:init
   ```

   `secrets:init` 创建随机主密钥，已有文件时明确报错，不覆盖旧密钥。
   后续启动复用该文件；`secrets/` 不纳入 Git。

5. 执行数据库迁移和管理员初始化：

   ```powershell
   npm run db:migrate
   "替换为至少12字符的管理员密码" |
     npm run admin:init -- --username admin --password-stdin
   ```

   初始化要求显式传入用户名和密码；没有默认密码或公开初始化
   接口。生产环境只在首次部署或明确重置时运行。

6. 构建并启动：

   ```powershell
   npm run dev
   ```

   工作台为 `http://127.0.0.1:4400/`，管理端为
   `http://127.0.0.1:4400/admin`。生产方式使用
   `npm run build` 后 `npm start`；端口被占用时加 `-- --port 4401`。

## Linux Docker Compose

下面为 PostgreSQL 部署。SQLite 使用同一个镜像和 `compose.sqlite.yaml`，
不启动数据库服务；配置 `.env` 中的 Origin 和密钥后执行：

```sh
docker compose -f compose.sqlite.yaml run --rm app node scripts/db-migrate.mjs
printf '%s' '替换为至少12字符的管理员密码' |
  docker compose -f compose.sqlite.yaml run --rm -T app \
    node scripts/admin-account.mjs init --username admin --password-stdin
docker compose -f compose.sqlite.yaml up -d app
```

SQLite 数据与任务位于 `sqlite-data` 卷，主密钥仍为独立只读绑定文件。

1. 创建部署文件：

   ```sh
   cp .env.example .env
   mkdir -p secrets
   umask 077
   openssl rand -hex 32 > secrets/master-key
   ```

   容器以 `uid=1000(node)` 读取该只读绑定文件。若以上步骤由 root
   执行，需在启动应用前将主密钥归属交给容器用户并保持最小权限：

   ```sh
   chown 1000:1000 secrets/master-key
   chmod 600 secrets/master-key
   ```

2. 修改 `.env` 中的 `POSTGRES_PASSWORD`（建议使用 `openssl rand -hex 32` 生成的十六进制值）、
   `SUB_CONVERT_ORIGIN` 和
   `DATABASE_URL`。生产 `SUB_CONVERT_ORIGIN` 应是反向代理实际 HTTPS Origin。

3. 启动数据库：

   ```sh
   docker compose -f compose.yaml up -d db
   ```

4. 执行一次迁移和管理员初始化：

   ```sh
   docker compose -f compose.yaml run --rm app node scripts/db-migrate.mjs
   printf '%s' '替换为至少12字符的管理员密码' |
     docker compose -f compose.yaml run --rm -T app \
       node scripts/admin-account.mjs init --username admin --password-stdin
   ```

5. 启动应用：

   ```sh
   docker compose -f compose.yaml up -d app
   docker compose -f compose.yaml logs -f app
   ```

应用容器以 `node` 非 root 用户运行，`/var/lib/sub-convert` 是私有结果卷，
`/run/secrets/sub_convert_master_key` 只读挂载主密钥；数据库没有 `ports` 映射，
只在 Compose 网络内可达。

## 旧资料迁移

迁移命令默认只读预览，不会修改旧目录：

```sh
node scripts/import-legacy.mjs --source ./tmp/chatgpt-onboarding-console
```

确认记录和工作区后再显式写入所选数据库：

```sh
node scripts/import-legacy.mjs \
  --source ./tmp/chatgpt-onboarding-console \
  --target-output-root ./data/sub-convert \
  --scope admin:admin \
  --apply
```

脚本按 `(scope,email)` 幂等写入，并使用新任务实体写入所选数据库。旧任务目录
会复制到 `--target-output-root/<jobId>/`，数据库记录的下载、检查点和辅助结果
路径都指向复制后的目录；源目录、DPAPI/Keychain 凭据和源文件均不修改、不删除。
同一旧任务 ID 在不同工作区发生主键冲突时会使用稳定哈希后缀，不覆盖已有任务。
可读取到的旧凭据会进入 AES-256-GCM 密文存储，绝不写入 `view`、选择集或日志；
找不到旧凭据时只导入任务状态和文件，不伪造凭据恢复，后续操作会按现有状态要求
重新补充资料。真实迁移前先备份旧目录、数据库卷和主密钥。

## 备份与恢复

```sh
docker compose -f compose.yaml exec -T db pg_dump \
  -U "$POSTGRES_USER" "$POSTGRES_DB" > backup.sql
docker compose -f compose.yaml cp app:/var/lib/sub-convert ./backup-app-data
```

同时离线保存 `secrets/master-key`。只恢复数据库而没有同一主密钥时，凭据密文
保持不可读；只恢复结果卷而没有数据库登记时，应用不会自动扫描未知任务。

## 当前验证边界

- `Dockerfile`、Compose YAML 和迁移脚本可做静态语法检查。
- 未在本轮触碰现有 4400 实例，也未使用真实账号、真实上游或生产数据库。
- Linux 镜像首次构建需要拉取 `node:22-bookworm-slim`、`postgres:18` 和
  `postgres:18-alpine`；发布时应记录实际镜像 digest。

## Linux Compose 隔离实测（2026-12-06）

使用独立 Compose 项目 `sub-convert-fixture-20261206` 完成了从数据库创建、
迁移、管理员初始化、Key 创建与登录、模块矩阵、脱敏集成设置到应用重启后的
完整链路验证。该 fixture 使用独立的 PostgreSQL 数据库和命名卷，宿主端口为
`45187`，容器内部仍使用 `4400`；没有触碰现有宿主 `4400` 服务，也没有使用
真实账号或生产数据库。

```text
docker compose --project-name sub-convert-fixture-20261206 \
  --env-file .env up -d db
docker compose --project-name sub-convert-fixture-20261206 \
  --env-file .env build app
docker compose --project-name sub-convert-fixture-20261206 \
  --env-file .env up -d --force-recreate app
docker compose --project-name sub-convert-fixture-20261206 \
  --env-file .env run --rm app node scripts/db-migrate.mjs
docker compose --project-name sub-convert-fixture-20261206 \
  --env-file .env run --rm -T app \
  node scripts/admin-account.mjs init --username fixture-admin --password-stdin
docker compose --project-name sub-convert-fixture-20261206 \
  --env-file .env restart app
```

实测结果：

- PostgreSQL 容器健康状态为 `healthy`，迁移 `001_initial.sql` 成功应用；
  `schema_migrations`、`app_admin`、`access_keys`、`app_sessions`、
  `app_settings`、`app_credentials` 和 `app_jobs` 等表均可用。
- 再次运行 `node scripts/db-migrate.mjs` 为幂等操作，不清空或重建已有数据。
- `GET /api/health/live` 返回 `200 {"status":"alive"}`；
  `GET /api/health/ready` 返回 `200 {"status":"ready"}`。
- `/` 和 `/admin` 静态入口均返回 HTTP 200。
- fixture 管理员登录返回 HTTP 200；管理员会话 scope 为 `admin:admin`。
- 管理员创建 `final-fixture-key` 返回 HTTP 201，配置
  `maxConcurrency=3` 和 `modules=["authorization","token_refresh"]`；
  使用该 Key 登录返回 HTTP 200，工作区 scope 为 `key:<id>`。
- Key 登录后的 bootstrap 模块矩阵为：
  `authorization=true`、`token_refresh=true`，`probe`、`online_mfa`、
  `account_setup`、`sms`、`sub2api_upload` 均为 `false`；并发上限返回
  `concurrency=3`。
- 管理员 PATCH 集成设置时写入 fixture-only Sub2API 地址和密钥；PATCH
  响应及后续 `GET /api/admin/settings` 均只返回
  `adminApiKey.configured=true`，不返回明文密钥。
- PostgreSQL `app_settings.secret` 查询结果为 AES-256-GCM 密文 JSON，
  不包含 `fixture-only-secret-20261206` 明文。
- 应用重启后再次执行健康检查、管理员登录和 Key 登录均成功，说明数据库中的
  管理员、Key、会话、策略和集成设置没有依赖容器内存；重启后设置仍返回
  `adminApiKey.configured=true` 且不回显密钥。
- 应用容器以 `uid=1000(node)` 运行，RootFS 为只读；结果卷和 `/tmp` 为显式
  可写挂载。
- 本次 Compose 构建的应用镜像容器 Image ID 为
  `sha256:a956acd7903a9d9f37d99dfb995d11e3bde04db429d5fc7c460d262389303551`。
- 本次只验证本地 fixture 的 HTTP、数据库和容器生命周期；没有执行真实 OAuth、
  真实账号登录、真实短信、真实 Sub2API 或任何生产上游验证。
