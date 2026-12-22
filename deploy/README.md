# VPS 全新 PostgreSQL 部署

本项目使用独立 Compose 项目 `sub-convert`，不复用现有 sub2api 的数据库、
网络或数据卷。生产模板为项目根目录的 `compose.production.yaml`。

## 部署目录

```text
/opt/sub-convert/
├── compose.yaml
├── .env
├── release.json
└── secrets/
    ├── master-key
    └── bootstrap-admin.json
```

`.env` 保存镜像引用、PostgreSQL 配置和实际 Origin。
`secrets/master-key` 是独立主密钥文件，权限 `600`，属主 `1000:1000`。
管理员初始化资料仅保存在私密文件中，不写入镜像和命令日志。

当前入口使用 HTTP IP 加端口，`SUB_CONVERT_ORIGIN` 必须与浏览器实际访问地址一致。
后续接入域名时更新 Origin，再按新的配置重建应用容器。

## 首次启动顺序

在 `/opt/sub-convert` 执行：

```sh
docker compose pull
docker compose up -d --wait --wait-timeout 120 db
docker compose run --rm --no-deps app node scripts/db-migrate.mjs
```

将管理员密码通过标准输入传给下面命令，不放入命令参数或公共环境文件：

```sh
docker compose run --rm --no-deps -T app \
  node scripts/admin-account.mjs init --username admin --password-stdin
docker compose up -d --wait --wait-timeout 120 app
docker compose ps
```

管理员初始化只在全新数据库执行一次。迁移或管理员维护命令与运行中的应用
共用数据库实例锁；后续维护时先停止本项目的 app，再执行命令。

## 状态检查

```sh
docker compose ps
docker compose logs --tail 100 app
docker compose exec -T app node -e \
  "fetch('http://127.0.0.1:4400/api/health/ready').then(async r=>console.log(r.status,await r.text()))"
```

`db` 与 `app` 均应为 `healthy`。
应用 CLI 在数据库永久失效或实例锁丢失后清理资源并非零退出，
Compose 的 `restart: unless-stopped` 会启动全新的进程重新取得锁。

## 持久化和备份

- PostgreSQL 卷：`sub-convert_db-data`。
- 应用结果卷：`sub-convert_app-data`。
- 主密钥：`secrets/master-key`，与数据库备份一起单独保留。
- 镜像引用和来源摘要记录在 `release.json`。
- 停止服务使用 `docker compose stop`，保留命名卷。

```sh
docker compose exec -T db sh -c \
  'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > backup.sql
docker compose cp app:/var/lib/sub-convert ./backup-app-data
```
