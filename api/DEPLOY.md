# Relation 后端部署说明

> 本文仅供旧云端部署与迁移维护。Windows 正式版由 Launcher 管理本机 API 和 PGlite，无需独立服务器、域名或 Docker。见[本地模式](../docs/LOCAL-FIRST.md)。
> 维护旧云端部署时使用仓库根目录的 `deploy/docker-compose.prod.yml`。
> 它包含 web 镜像、Nginx 同源 `/api/` 反代、SPA 回退、仅容器内可见的 PostgreSQL、
> 持久化的数据库卷与迁移备份卷。开发环境仍可使用本文件下方的 `api/docker-compose.yml`。
>
> 微信读取已不再由 API 代理：浏览器直接连接用户本机的 Relation 助手（一次性配对 +
> 短期会话）。`/api/v1/wechat/*` 仅保留为 410 提示，旧调用方需升级前端。

本文件覆盖本地开发、Docker、数据库备份恢复、Nginx、HTTPS 与宝塔面板部署。当前阶段只做本地开发与测试，不购买服务器、不连接公网。

## 1. 目录结构

```
api/
├─ src/                 # 后端源码（Hono 单体）
│  ├─ index.ts          # 服务入口
│  ├─ app.ts            # 路由与中间件组装
│  ├─ config.ts         # 环境变量校验
│  ├─ lib/              # 错误、日志脱敏、密码哈希、鉴权、响应格式
│  ├─ db/               # 连接池与迁移器
│  ├─ features/         # auth / contacts / conversations / messages / reports / personas
│  └─ migrate.ts        # 迁移 CLI
├─ migrations/          # SQL 迁移脚本（按文件名顺序执行，幂等）
├─ Dockerfile
├─ docker-compose.yml
├─ docker/postgres/init # 首次初始化脚本（创建测试库）
└─ .env.example
```

## 2. 环境变量

复制 `.env.example` 为 `.env` 后按需修改。关键项：

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 连接串 |
| `TEST_DATABASE_URL` | 集成测试库连接串（docker compose 已自动创建 `relation_test`） |
| `PORT` | 服务端口，默认 3000 |
| `SESSION_TTL_SECONDS` | 会话有效期，默认 7 天 |
| `CORS_ORIGIN` | 允许的跨域来源，多个用逗号分隔 |

## 3. 数据库启动

使用 Docker Compose 启动 PostgreSQL（本机无需安装 psql 客户端）：

```bash
cd api
docker compose up -d db
```

首次启动会执行 `docker/postgres/init` 下的初始化脚本，自动创建 `relation` 与 `relation_test` 两个库。

## 4. 后端启动

```bash
cd api
npm install
npm run migrate        # 执行数据库迁移（幂等）
npm run dev            # 开发模式（tsx watch，默认端口 3000）
```

生产构建与运行：

```bash
npm run build          # 编译到 dist/
npm start              # node dist/index.js
```

健康检查：`GET http://localhost:3000/health`

## 5. Docker 全栈启动

```bash
cd api
docker compose up -d --build
```

`api` 容器启动时会先执行迁移（`node dist/migrate.js`）再启动服务，并等待数据库健康检查通过。验证：

```bash
curl http://localhost:3000/health
```

## 6. 测试

```bash
npm test                         # 单元测试（无需数据库）
docker compose up -d db          # 集成测试前确保数据库就绪
# 在 PowerShell 中设置测试库后运行全部测试（含集成）
$env:TEST_DATABASE_URL='postgres://relation:relation@localhost:5432/relation_test'
npm test
```

集成测试会连接 `TEST_DATABASE_URL`，先跑迁移、清空业务表，再验证注册/登录/数据保存/用户隔离/密码重置。

## 7. 数据备份与恢复

备份（在宿主机执行，容器名为 `relation-postgres`）：

```bash
docker exec relation-postgres pg_dump -U relation -Fc relation > relation_backup.dump
```

恢复：

```bash
docker exec -i relation-postgres pg_restore -U relation -d relation --clean --if-exists < relation_backup.dump
```

建议在恢复前先备份现有数据。定时备份可用 cron / 计划任务调用上述命令。

## 8. Nginx 反代（预留）

部署到香港云服务器时，将 3000 端口反代到 443：

```nginx
server {
    listen 443 ssl;
    server_name your-domain.example;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    client_max_body_size 20m;

    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # 前端静态资源（由宝塔/前端构建产物提供）
    location / {
        root /var/www/relation/web/dist;
        try_files $uri /index.html;
    }
}
```

## 9. HTTPS 说明

- 证书通过 `certbot`（Let's Encrypt）或宝塔面板的「SSL」功能申请，自动续期。
- 前端必须通过 HTTPS 访问，才能安全调用后端并存储登录会话 Cookie/令牌。
- 后端 `CORS_ORIGIN` 需配置为实际 HTTPS 域名。

## 10. 宝塔面板部署说明（预留）

1. 服务器安装宝塔面板后，在「软件商店」安装 PostgreSQL 与 Node.js 环境（或仅用 Docker）。
2. 将本仓库上传到服务器（或 `git pull`），在 `api/` 下执行 `npm install && npm run build`。
3. 用「数据库」创建 `relation` 库与用户，把连接串写入 `api/.env`。
4. 用「进程守护管理器」托管 `npm start`，或用 `docker compose up -d`。
5. 在「网站」中添加站点并配置 Nginx（见第 8 节），开启 SSL。
6. 前端 `web/` 执行 `npm run build` 后，将 `web/dist` 设为站点目录。

## 安全注意

- 密码使用 scrypt 哈希，会话令牌只存 SHA-256 哈希；日志脱敏，不记录密码/令牌/聊天内容。
- 所有业务数据按 `user_id` 隔离，读写均校验归属。
- 后端不接收、不存储 API Key（API Key 由前端设备级安全存储管理，详见前端侧设计）。
- 生产环境务必修改默认数据库密码，并通过环境变量/密钥管理注入，不要提交 `.env`。
