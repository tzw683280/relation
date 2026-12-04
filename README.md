<p align="center">
  <img src="assets/branding/relation-icon.png" width="96" height="96" alt="Relation 图标">
</p>

# Relation

Relation 是一个本地优先的关系档案与关系分析工具：把用户授权导入的聊天记录整理成可追溯的联系人档案，并提供关系分析、沟通顾问、人物风格与待办提取。

**数据边界：**

- 正式发行版为**本地优先**：联系人、聊天记录、报告、关系档案与待办全部保存在本机
  `%LOCALAPPDATA%\Relation\data`（嵌入式 PostgreSQL / PGlite），不需要注册账号、登录或连接官方云服务器。
- 首次使用时只需配置自己的 AI API Key；Key 存入 Windows Credential Manager，不进入业务数据库，
  也不进入加密备份。
- 换电脑时导出加密备份，在新电脑安装后导入即可恢复；备份密码独立于 API Key。
- 浏览器只与本机 `127.0.0.1` 上的 API 和微信助手通信；AI 分析仍会调用模型服务商，需要网络。

> 仓库同时保留云端模式代码（Hono + PostgreSQL + 账号体系）供已有部署与数据迁移使用；
> 本地模式通过 `RELATION_LOCAL_MODE=true` 启用，发行安装包默认使用本地模式。

## 架构（本地优先）

```text
Relation Launcher (C# / WebView2)
  ├─ 本机 API (Hono + Node，127.0.0.1:<apiPort>)  → 业务 API + 生产前端静态文件
  │     └─ 嵌入式 PostgreSQL（PGlite，%LOCALAPPDATA%\Relation\data）
  └─ 本机助手 (Node bridge + Python，127.0.0.1:47653)
        ├─ Python + wx4 读取 Windows 微信 4.x
        ├─ Node bridge.mjs 提供受限本地 HTTP 接口
        └─ Windows Credential Manager 保存 API Key
```

- Launcher 启动本机 API 与微信助手，健康检查通过后用 WebView2 加载本机前端。
- 本机 API 只监听回环地址，并要求 Launcher 每次启动随机注入的访问令牌。
- 生产前端是 `web/dist` 构建产物，由本机 API 直接提供，不使用 Vite 开发服务器。

## 当前能力

| 模块 | 状态 |
| --- | --- |
| 本地数据持久化（PGlite，无需安装数据库） | 已实现 |
| 本机固定用户数据空间，免注册免登录 | 已实现 |
| 设备配对、短期本机会话 | 已实现 |
| 微信状态、账号、连接、会话、消息读取 | 已实现，兼容范围取决于微信 4.x 版本 |
| 聊天记录导入与增量导入 | 已实现 |
| 联系人与关系档案 | 已实现 |
| 关系分析：分段阅读、阶段检测、报告生成 | 已实现 |
| 历史报告与多报告整合 | 已实现 |
| 沟通顾问 | 已实现 |
| 人物风格与档案变化检测 | 已实现 |
| 待办扫描与确认 | 已实现 |
| 导入/分析/扫描的暂停、继续、停止 | 已实现 |
| 加密备份与跨设备恢复（RCBK v1） | 已实现，需换机实测 |
| Windows 安装包（内置 Node/Python/API/前端） | 通过 GitHub Releases 分发；未签名，需在干净虚拟机验证 |
| 云端模式（PostgreSQL + 账号） | 保留兼容，供旧部署与历史数据迁移 |
| 微信读取引擎 | 继续使用 `wx4`（GPL-3.0）；接受 GPL 分发义务，不再以自主重写为前置条件 |

## 技术栈

- 前端：React 19、Vite 8、TypeScript、Tailwind CSS v4、React Router、Zustand、Zod。
- 本机 API：Node.js、Hono、PGlite（嵌入式 PostgreSQL）。
- 云端模式（可选）：PostgreSQL、Nodemailer。
- 本机助手：Node.js、Python 3.13（发行包内置）、`wx4`、Windows Credential Manager。
- 桌面壳：C# / .NET 10 WinForms + WebView2，self-contained 单文件发布。

## 环境要求

普通用户：Windows 10/11 x64，安装包已内置 Node、Python 与 .NET 运行时，不需要 Docker。

开发/云端模式：Node.js >= 22、npm >= 10、PostgreSQL 14+（或 `api/docker-compose.yml`）。

## 本地模式（正式运行形态）

```powershell
# 1. 构建前端与 API
cd web; npm run build; cd ..\api; npm run build; cd ..

# 2. 启动本机 API（示例：使用临时数据目录与本机令牌）
$env:RELATION_LOCAL_MODE='true'
$env:RELATION_DATA_DIR="$env:LOCALAPPDATA\Relation\data"
$env:RELATION_WEB_ROOT="<项目目录>\web\dist"
$env:RELATION_LOCAL_API_TOKEN='<至少 16 字节随机字符串>'
$env:PORT='47654'
node api\dist\index.js
```

- 首次启动自动执行 15 个数据库迁移并创建本机用户。
- 数据目录：`%LOCALAPPDATA%\Relation\data`；日志与 WebView2 数据：`%LOCALAPPDATA%\Relation\Launcher`。
- 访问 `/health` 返回 `service: relation-local-api` 与 `localMode: true`。
- 正式用户不需要手动执行上述命令，双击桌面 Relation 图标由 Launcher 完成。

## 开发调试（云端模式）

以下流程仅用于开发与旧云端部署，不是发行版运行方式。

### 1. 启动 PostgreSQL

```powershell
cd api
docker compose up -d db
```

该开发 Compose 使用本地默认账号 `relation/relation`，仅用于开发，不要用于公网。

### 2. 启动 API

```powershell
cd api
copy .env.example .env
npm install
npm run migrate
npm run dev
```

- API：`http://localhost:3000`
- 健康检查：`http://localhost:3000/health`
- `npm run dev` 和 `npm start` 会先执行数据库迁移。

### 3. 启动 Web

```powershell
cd web
copy .env.example .env.local
npm install
npm run dev
```

打开 `http://127.0.0.1:5173/`。

### 4. 启动本机助手

需要 Windows、Python 3.11+、Node.js 20+，并已登录微信：

```powershell
cd local-engine
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
node bridge.mjs
```

- 本机助手：`http://127.0.0.1:47653`
- 健康检查：`http://127.0.0.1:47653/health`
- 首次使用时，在网页中的本机助手卡片完成设备配对。
- 开发/内测可安装登录自启动：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
```

卸载自启动：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1
```

## Windows 安装包

**普通用户请从 GitHub Releases 下载安装包**，不要从源码仓库获取二进制运行时。
如果 Releases 尚未上传安装包，可按本节末尾的源码构建步骤生成。

- `Relation-Setup-x64.exe`
- `Relation-Setup-x64.exe.sha256`

当前版本：`v0.1.1`。安装包大小、SHA-256 与更新说明见 [RELEASE_NOTES.md](RELEASE_NOTES.md)。

```powershell
# 下载后校验完整性与版本
Get-FileHash .\Relation-Setup-x64.exe -Algorithm SHA256
Get-Content .\Relation-Setup-x64.exe.sha256
```

源码仓库不包含 `runtime/`（Node/Python 二进制）、`dist/`（安装包产物）以及任何用户数据。
安装包由 `launcher/` 与 `installer/` 构建，内置 Node 与 Python 运行时，用户不需要安装
.NET Runtime、Node.js、Python 或 Docker。版本号、SHA-256 与更新说明见
[RELEASE_NOTES.md](RELEASE_NOTES.md)。

从源码构建安装包：

```powershell
# 需要本地 .dotnet SDK 10、runtime\ 与 .tools\InnoSetup
powershell -ExecutionPolicy Bypass -File installer\build.ps1
```

本地构建产物（不提交到仓库）：

- `dist\Relation-Setup-x64.exe`
- `dist\Relation-Setup-x64.exe.sha256`

安装行为：

- 按当前用户安装到 `%LOCALAPPDATA%\Programs\Relation`，默认不要求管理员权限。
- 安装包已包含 `api/`（Hono 生产构建）、`web/`（Vite 生产产物）、Node、Python 与微信引擎。
- 安装向导不要求填写任何服务器地址；`launcher.json` 只包含本机端口（默认 API 47654、引擎 47653）。
- 创建桌面和开始菜单快捷方式，可在安装完成后立即启动。
- 检测 WebView2 Evergreen Runtime；缺失时调用微软官方引导程序。
- 卸载只删除程序文件，保留 `%LOCALAPPDATA%\Relation` 用户数据与 Credential Manager 凭据。
- 许可证与第三方声明见安装目录的 `LICENSE`、`THIRD_PARTY_NOTICES.md`、`licenses/`。
- 数据目录与备份说明见 [docs/LOCAL-FIRST.md](docs/LOCAL-FIRST.md)。

### 从旧版升级

Relation 目前不提供自动升级器。最稳妥的顺序是：

1. 完全退出旧版 Relation。
2. 通过 Windows“应用”或旧安装目录的 `unins000.exe` 卸载旧版。
3. 确认 `%LOCALAPPDATA%\Relation` 仍然存在；不要手动删除该目录。
4. 安装新版到默认目录 `%LOCALAPPDATA%\Programs\Relation`，启动后会自动读取原数据库与 Credential Manager 中的 API Key。

卸载程序只删除程序文件，不删除用户数据、备份和凭据。若直接覆盖安装，Inno Setup 会复用旧安装目录，也可正常读取原数据，但可能保留旧版多余文件，因此更推荐先卸载再安装。

## 环境变量

### API

参考 [api/.env.example](api/.env.example)：

| 变量 | 说明 |
| --- | --- |
| `NODE_ENV` | `development` / `test` / `production` |
| `PORT` | API 端口，本地模式默认由 Launcher 指定（`47654`） |
| `RELATION_LOCAL_MODE` | `true` 时启用本地模式（PGlite + 本机固定用户 + 本机令牌） |
| `RELATION_DATA_DIR` | 本地数据目录，默认 `%LOCALAPPDATA%\Relation`；Launcher 设为 `...\Relation\data` |
| `RELATION_WEB_ROOT` | 生产前端目录（`web/dist`），由 API 直接提供 |
| `RELATION_LOCAL_API_TOKEN` | Launcher 注入的本机访问令牌，只存在于进程环境变量 |
| `RELATION_MIGRATIONS_DIR` | 迁移目录；默认按工作目录或 `dist/../migrations` 解析 |
| `DATABASE_URL` | 云端模式 PostgreSQL 连接串（本地模式不使用） |
| `CORS_ORIGIN` | 允许的前端来源，逗号分隔 |
| `SESSION_TTL_SECONDS` | 登录会话有效期（云端模式） |
| `SMTP_*` / `MAIL_FROM` | 注册与找回密码的邮件服务（云端模式） |
| `WECHAT_ENGINE_*` | 本机微信引擎地址与令牌文件 |

生产/云端模式必须使用随机强密码和真实 HTTPS 域名，不能沿用开发默认值。
本地模式只监听 `127.0.0.1`，并校验 Host 与 Origin。

### Web

参考 [web/.env.example](web/.env.example)：

| 变量 | 说明 |
| --- | --- |
| `VITE_API_BASE_URL` | API 地址；生产建议留空并使用同源 `/api/` |
| `VITE_DEMO_MODE` | 是否显示演示数据 |
| `VITE_APP_NAME` | 应用显示名称 |

### 本机助手

| 变量 | 说明 |
| --- | --- |
| `RELATION_ALLOWED_ORIGINS` | 允许访问本机助手的来源；本地模式为本机 API 来源 |
| `RELATION_CLOUD_API_URL` | 设备配对校验地址；本地模式指向本机 API |
| `RELATION_ENGINE_PORT` | 本机端口，默认 `47653` |
| `RELATION_ENGINE_NAME` | 配对时显示的设备名称 |

## 常用命令

### Web

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 开发服务器 |
| `npm run build` | 类型检查 + 生产构建 |
| `npm run typecheck` | TypeScript 检查 |
| `npm run lint` | ESLint |
| `npm test` | Vitest |
| `npm run test:e2e` | Playwright |
| `npm run license:check` | 依赖许可证检查 |

### API

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 开发模式（先执行迁移） |
| `npm run migrate` | 执行数据库迁移 |
| `npm run typecheck` | TypeScript 检查 |
| `npm test` | Vitest |
| `npm run build` / `npm start` | 编译并启动 |

### 本机助手

| 命令 | 作用 |
| --- | --- |
| `node bridge.mjs` | 启动本地助手 |
| `python engine_cli.py <command>` | 直接调用引擎 CLI |
| `scripts/install-autostart.ps1` | 安装 Windows 登录自启动 |
| `scripts/uninstall-autostart.ps1` | 移除自启动 |

## 设备配对与安全

- 本地模式不需要账号：Launcher 每次启动生成随机访问令牌，只注入本机 API 与当前页面。
- 页面通过本机 API 申请一次性配对码，配对码 5 分钟有效、一次性使用，只存哈希。
- 本机助手用配对码完成绑定；长期绑定只保存在 Windows Credential Manager。
- 浏览器只获得 15 分钟有效的短期本机会话，仅保存在内存，不写入 localStorage。
- 本机助手只监听回环地址，校验 Host、Origin、短期会话和设备绑定。
- 解除绑定后，短期会话最迟在过期时失效。
- API Key 只能通过状态接口查询是否存在，明文读取对页面关闭。
- 云端模式保留相同的配对协议，但正式发行版不依赖云端账号。

详细说明见 [local-engine/README.md](local-engine/README.md) 和 [docs/LOCAL-FIRST.md](docs/LOCAL-FIRST.md)。

## 生产部署

部署模板位于：

- [deploy/docker-compose.prod.yml](deploy/docker-compose.prod.yml)
- [deploy/nginx/relation.conf.template](deploy/nginx/relation.conf.template)
- [deploy/nginx/relation.ssl.conf.template](deploy/nginx/relation.ssl.conf.template)
- [deploy/.env.production.example](deploy/.env.production.example)

模板包含：

- Web 静态资源与同源 `/api/` 反向代理
- SPA 路由回退
- PostgreSQL 不映射宿主端口
- 生产环境随机密码校验
- 备份卷与 HTTPS 配置模板

### 公网静态链接 + 独立 API

如果前端部署在 Trae 等静态托管，而 API 部署在另一台服务器，**只部署前端是不够的**。静态页面没有 PostgreSQL，也没有注册/登录接口。

需要：

1. 单独部署 `api/` 与 PostgreSQL，并给 API 一个 HTTPS 公网地址。
2. API 设置 `NODE_ENV=production`、强密码 `DATABASE_URL`、`CORS_ORIGIN=https://你的前端公网域名`。
3. 配置 `SMTP_*`，否则注册和找回密码无法发送验证码。
4. 前端构建时设置 `VITE_API_BASE_URL=https://你的API域名`；或者部署后修改 `dist/runtime-config.js`：

```js
window.__RELATION_CONFIG__ = {
  apiBaseUrl: 'https://api.example.com',
}
```

5. 刷新页面即可生效，不需要重新构建。公网 HTTPS 页面不能指向 `http://localhost:3000`，浏览器会按混合内容拦截。

### 从旧版本云端账号迁移到本地

旧版本（PostgreSQL 云端账号）的数据不会被自动删除，也不会被本地模式修改。迁移步骤：

1. 在仍可访问旧版前端的设备上，登录旧账号并导出账号加密备份（RCBK v1）。
2. 安装新版 Relation（本地模式），双击图标进入本机数据空间。
3. 打开「数据管理 → 导入备份恢复」，选择备份文件并输入备份密码。
4. 界面会提示备份来自旧账号；勾选「我确认将该备份导入本机」后恢复。
5. 恢复采用合并写入，同 ID 记录以备份为准；恢复前会自动生成本机数据库快照，
   完成后显示联系人、会话、消息、报告、档案与待办的实际数量。

旧云端 API 与数据库保持原样，迁移失败不会破坏原数据。详细说明见
[docs/LOCAL-FIRST.md](docs/LOCAL-FIRST.md)。

## Windows 桌面交付现状

- 安装包内置 Launcher、本机 API、生产前端、Node、Python 与微信引擎；用户不需要安装
  Node.js、Python、.NET 或 Docker。
- 从 GitHub Releases 下载并安装；安装包未做代码签名，Windows SmartScreen 可能提示。
- 启动流程：Launcher → 本机 API（含数据库迁移）→ 微信助手 → WebView2 加载本机前端。
- 普通用户安装过程不要求填写任何服务器地址。
- 微信版本更新可能影响读取兼容性，当前不承诺覆盖所有 4.x 版本。

已确定的 Windows 分发决策：

- 接受 GPL-3.0，继续使用现有 `wx4` 读取实现。
- 保留 `bridge.mjs`（Node）与 `engine_cli.py`（Python）架构。
- 不把 Node Bridge 重写为 Python，也不把自主微信引擎作为发布前置条件。
- Launcher 随包携带 Node 运行时与便携 Python；用户不需要安装 Node、Python 或 Docker。
- 本机 API 与 React 生产前端进入安装包；云端 PostgreSQL 与账号体系仅在云端模式使用。

详细打包方案、进程管理、体积与许可证义务见
[docs/WINDOWS-DISTRIBUTION.md](docs/WINDOWS-DISTRIBUTION.md)。

## 隐私与数据

- 微信原始数据库只读，不修改微信目录。
- 解密缓存位于 `%LOCALAPPDATA%\Relation\wechat-cache`。
- 联系人、聊天记录、报告、关系档案与待办保存在 `%LOCALAPPDATA%\Relation\data`。
- API Key 只保存在本机 Windows Credential Manager，不进入数据库、备份或日志。
- 加密备份使用独立备份密码（PBKDF2-SHA256 600k + AES-256-GCM + SHA-256 校验），
  文件可带到另一台电脑恢复；忘记密码无法恢复。
- 日志不记录聊天正文、报告正文、API Key 或备份密码。
- 不要提交 `.env`、`.bridge-token`、数据库备份或真实聊天数据。

## 许可证

Relation 以 **GPL-3.0** 发布，见根目录 [LICENSE](LICENSE)。

Copyright (C) 2026 Relation contributors。

第三方组件、运行时与许可证义务见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)；
安装包内的 `licenses/` 目录包含各组件许可证全文。

`local-engine/moect/wx4` 来自 Moect / WeChatMsg 生态，按 GPL-3.0 分发；相关版权、第三方声明和上游提交记录保留在：

- [local-engine/moect/LICENSE](local-engine/moect/LICENSE)
- [local-engine/moect/THIRD_PARTY_NOTICES.md](local-engine/moect/THIRD_PARTY_NOTICES.md)
- [local-engine/moect/UPSTREAM-REVISION.txt](local-engine/moect/UPSTREAM-REVISION.txt)
- [local-engine/NOTICE.md](local-engine/NOTICE.md)

商业分发或闭源发布前，需要履行 GPL-3.0 的源码与许可证义务。当前项目已接受 GPL-3.0 分发，不计划以自主重写微信引擎作为 Windows 发布的前置条件；如果未来改为闭源分发，需另行决策并替换当前 GPL 读取组件，或就进程边界与分发方式取得法律意见。微信数据读取还涉及腾讯服务条款与用户授权，请自行完成合规评估。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构与通信 |
| [docs/DATA-MODEL.md](docs/DATA-MODEL.md) | 数据模型、去重与迁移 |
| [docs/IMPORT-SPEC.md](docs/IMPORT-SPEC.md) | 导入与解析规则 |
| [docs/AI-PIPELINE.md](docs/AI-PIPELINE.md) | 关系分析流程与报告结构 |
| [docs/SECURITY.md](docs/SECURITY.md) | 威胁模型与安全边界 |
| [docs/PRIVACY.md](docs/PRIVACY.md) | 数据驻留与隐私边界 |
| [docs/TESTING.md](docs/TESTING.md) | 测试策略 |
| [docs/PHASES.md](docs/PHASES.md) | 阶段计划（阶段 0 历史文档） |
| [docs/WINDOWS-DISTRIBUTION.md](docs/WINDOWS-DISTRIBUTION.md) | Windows Launcher、Node/Python 打包与 GPL 分发 |
| [docs/LOCAL-FIRST.md](docs/LOCAL-FIRST.md) | 本地优先架构、数据目录、备份恢复与历史数据迁移 |
| [api/DEPLOY.md](api/DEPLOY.md) | 后端部署与备份 |
| [local-engine/README.md](local-engine/README.md) | 本机助手接口与配对 |

## 当前限制

- 安装包尚未代码签名，也未在干净虚拟机完成完整安装/卸载/换机恢复验证。
- 本地数据库（PGlite）随应用进程运行，暂不支持多实例同时写入同一数据目录。
- 微信读取依赖 `wx4` 与特定微信 4.x 版本。
- 报告生成是单次模型请求，只能停止，不能请求中途暂停。
- 沟通顾问、人物风格、档案变化检测等单次任务没有断点续跑。
- 媒体、朋友圈、收藏不在当前读取范围。
- 导入后微信新增消息需要重新连接/刷新解密缓存。
- AI 分析需要网络并会把相关聊天内容发送给所选模型服务商。

## 贡献

提交前请至少运行：

```powershell
cd web
npm run typecheck
npm run lint
npm test

cd ..\api
npm run typecheck
npm test
```

不要提交真实聊天记录、API Key、`.env`、`.bridge-token`、数据库备份或用户上传文件。
