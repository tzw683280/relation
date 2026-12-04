# Windows 分发方案（2026-11-29 决策）

> 状态：Launcher 与 Inno Setup 安装包均已实现；当前正式构建为 v0.1.1（2026-12-04）。安装包未签名，尚未在干净 Windows 虚拟机完成端到端验证。  
> 本文描述当前决策、打包路线与构建结果；第 14 节保留 2026-11-29 的原型验证记录。

## 1. 决策

- 继续使用当前 `local-engine/moect/wx4` 读取微信。
- 接受 GPL-3.0，并履行对应源码、许可证和第三方声明义务。
- 保留 Node Bridge + Python Engine 架构。
- 不重写 `bridge.mjs`，不把 Bridge 移植到 Python。
- 不把自主微信读取引擎作为 Launcher 或 Windows 发布的前置条件。
- 云端继续使用 React + Hono + PostgreSQL。

## 2. 当前真实依赖链

```text
Relation.Launcher.exe（已实现）
  └─ node.exe bridge.mjs
       ├─ 监听 127.0.0.1:47653
       ├─ 按请求 spawn Python engine_cli.py
       ├─ 读取 Windows Credential Manager
       └─ 代理四家模型请求
            └─ engine_cli.py
                 └─ moect/wx4（GPL-3.0）
```

关键事实：

- [bridge.mjs](../local-engine/bridge.mjs) 是长驻本机 HTTP 服务，只使用 Node 内置模块。
- `engine_cli.py` 不是长驻进程；Bridge 每次请求通过子进程执行一次 CLI。
- Bridge 已支持 `RELATION_ENGINE_PYTHON` 环境变量，默认仍是 `local-engine/.venv/Scripts/python.exe`。
- `RELATION_ALLOWED_ORIGINS`、`RELATION_CLOUD_API_URL`、`RELATION_ENGINE_PORT`、`RELATION_ENGINE_NAME` 由 Launcher 注入。
- API Key 和本机配对绑定仍在 Windows Credential Manager。
- 云端 API、PostgreSQL、React 前端不进入安装包。

## 3. 推荐的最简架构

```text
Tauri 2 Launcher（或 C# WinForms/WPF + WebView2）
  ├─ WebView2 → https://relation.example.com
  ├─ 进程监督 → node.exe bridge.mjs
  ├─ 首次启动 → 下载/解压 runtime 包
  ├─ 退出清理 → 停止 Node Bridge 及其子进程
  └─ 预留更新接口
```

推荐理由：

- Tauri 安装包小，使用系统 WebView2。
- 可把 Node/Python 运行时作为 sidecar 或下载包分发，不要求用户安装。
- 不改现有云端 API 和本机配对协议。
- 不引入 Electron 的 Chromium 体积。

如果团队不想引入 Rust，可用 **C# .NET 8 + WebView2**；Windows 进程管理更直接，但体积更大。

## 4. Node Bridge 分发

### 首版方案：内置便携 Node

运行时目录示例：

```text
%LOCALAPPDATA%\Programs\Relation\
  Relation.exe                 # Launcher
  runtime\
    node\
      node.exe
    bridge\
      bridge.mjs
    engine\
      engine_cli.py
      moect\wx4\
      ...
```

Launcher 启动：

```text
node.exe bridge.mjs
```

并注入：

```text
RELATION_ENGINE_PYTHON=<runtime>\python\python.exe
RELATION_ALLOWED_ORIGINS=https://relation.example.com
RELATION_CLOUD_API_URL=https://relation.example.com
RELATION_ENGINE_PORT=47653
```

优点：

- `bridge.mjs` 不需要重写；
- 不要求用户安装 Node；
- 只需要随包携带 `node.exe`。

注意：

- 需要随包保留 Node.js 的 LICENSE；
- Node 版本固定，后续通过 runtime 包升级；
- 不要依赖系统 PATH 中的 `node`。

## 5. Python Engine 分发

### 方案 A：便携 Python + 源码（改动最少）

把 Python 3.11 运行时、`engine_cli.py`、`moect/wx4` 和依赖放入 runtime：

```text
runtime\python\python.exe
runtime\engine\engine_cli.py
runtime\engine\moect\wx4\
```

Launcher 设置 `RELATION_ENGINE_PYTHON` 指向该 `python.exe`。

优点：

- 完全兼容当前 Bridge 的 `python engine_cli.py` 调用方式；
- 不需要修改 Bridge；
- 排查问题容易。

缺点：

- 体积比 PyInstaller 单 exe 略大；
- 源码可见（项目本身按 GPL-3.0 分发，可接受）。

### 方案 B：PyInstaller onedir（推荐评估）

PyInstaller 可以把 Python 解释器、`engine_cli.py`、`wx4`、`psutil`、`pycryptodomex`、`zstandard` 打成目录。

但当前 Bridge 固定执行：

```text
<python> engine_cli.py <command>
```

如果使用 `RelationEngine.exe`，需要做一处很小的兼容调整，例如：

- 增加 `RELATION_ENGINE_COMMAND`，直接执行 `RelationEngine.exe`；或
- 让 PyInstaller 入口识别并忽略第一个脚本参数；或
- 继续保留一个极薄的 `engine_cli.py` 包装入口。

**建议首版用方案 A 验证安装链路，再评估方案 B。** 两者都不改变微信读取逻辑。

## 6. Launcher 首次启动流程

1. 用户从 GitHub Releases 下载安装包。
2. 检查 Windows 10 1809+ / Windows 11 x64。
3. 检查 WebView2 Runtime；缺失时运行微软官方引导程序。
4. 检查 `%LOCALAPPDATA%\Programs\Relation\runtime`。
5. 首次启动下载 runtime 包，校验 SHA-256 后解压。
6. 启动 `node.exe bridge.mjs`。
7. 等待 `http://127.0.0.1:47653/health`。
8. 打开 WebView2 加载云端前端。
9. 用户在网页中登录并完成一次性设备配对。
10. 关闭窗口时停止 Bridge，清理自己启动的子进程。

> 注意：以上是 2026-11-29 的云端原型流程。正式发行版为本地优先，不要求登录；实际启动流程见 README 的“架构（本地优先）”一节。

## 7. 进程与退出管理

- Launcher 使用命名 Mutex 防止重复打开。
- 启动 Bridge 前检查 47653 端口；已有实例时调用 `/health` 校验 `engine` 标识。
- 使用 Windows Job Object，确保 Launcher 退出时清理子进程。
- 退出顺序：请求停止 → 等待 → 必要时终止进程树。
- 不按端口盲目杀进程，避免误杀其他程序。
- 不新增无用途的常驻服务。

## 8. 更新与回滚

首版可以只做手动更新，但结构上预留：

- 版本化 runtime 目录；
- 签名更新清单；
- 下载后 SHA-256 校验；
- 启动失败回滚旧目录；
- 保留 `%LOCALAPPDATA%\Relation` 和 Credential Manager 数据。

首版不要求实现完整自动更新系统。

## 9. 体积估算

估算依据：Node.js Windows 便携运行时、Python 3.11 + PyInstaller/便携运行时、Tauri 与 WebView2 常见发布体积。

| 组件 | 估算 |
| --- | --- |
| Tauri Launcher | 5–12 MB |
| Node 便携运行时 | 70–100 MB |
| Python 运行时 + 依赖（便携/onedir） | 50–80 MB |
| WebView2 Runtime | 系统已有；缺失时约 100–150 MB |
| 安装后磁盘占用 | 约 150–250 MB |
| 压缩运行时包 | 约 60–120 MB |

实际体积需在干净 Windows 虚拟机上测量。

## 10. 许可证义务

当前发行包包含 GPL-3.0 的 `wx4`，因此必须：

- 保留 GPL-3.0 全文和版权声明；
- 保留 Moect / WeChatMsg 来源与 `UPSTREAM-REVISION.txt`；
- 提供发行版本对应的完整源代码，或符合 GPL-3.0 的源码获取方式；
- 保留 Node.js、Python、PyInstaller、Tauri、WebView2、Inno Setup 等第三方许可证；
- 不把 GPL 代码宣称为自主实现；
- 不使用 Moect 的安装器/更新器代码冒充自主实现。

根目录 [LICENSE](../LICENSE) 与 [local-engine/NOTICE.md](../local-engine/NOTICE.md) 已存在，但仅有 LICENSE 文件不等于完成全部分发义务。

## 11. 已知风险

- Bridge 默认 `.venv` 路径必须由 Launcher 覆盖。
- PyInstaller 入口与当前 Bridge 调用方式需要兼容处理。
- Node/Python 运行时体积较大，首次下载需要网络。
- 未签名 Launcher 会被 SmartScreen 拦截。
- WebView2 缺失时需要官方引导程序。
- 重复启动、异常退出和子进程清理需要专门测试。
- 微信版本更新可能影响 `wx4` 兼容性。
- 公开分发微信读取能力涉及腾讯服务条款与用户授权，需要自行评估。

## 12. 最小实施步骤

1. 固定 Node 与 Python 运行时版本和目录布局。
2. 让 Launcher 注入 `RELATION_ENGINE_PYTHON`、Origin、云端 API 地址。
3. 用便携 Python 方案在干净 Windows 虚拟机验证 Bridge + engine_cli。
4. 制作 Tauri 或 C# Launcher 原型：单实例、启动、健康检查、退出清理。
5. 用 Inno Setup 做按用户安装包，检测/引导 WebView2。
6. 验证不安装 Node/Python 的机器可以启动。
7. 验证退出后没有残留 Node/Python 进程。
8. 补齐 GPL 与第三方许可证清单，再发布 GitHub Release。

## 13. 2026-11-29 便携运行时验证结果

本轮已在当前开发机完成最小验证，**尚未制作 Launcher 或安装包**。

### 运行时

- Node：官方 `v24.19.0 win-x64`，只使用 `node.exe`（Bridge 不依赖 npm 包）。
- Python：官方 `3.13.15 embed-amd64`。
- Python 依赖：`psutil 7.2.2`、`pycryptodomex 3.24.2`、`zstandard 0.25.0`。
- 依赖来自现有 `.venv/Lib/site-packages`，复制到 `runtime/python/Lib/site-packages`。
- `python313._pth` 增加了 `Lib\site-packages` 和 `..\..\local-engine`。

### 目录

```text
runtime/
  node/
    node.exe
    LICENSE
  python/
    python.exe
    python313.dll
    python313.zip
    Lib/
    DLLs/
    Scripts/
    python313._pth
```

### 验证结果

- `runtime\node\node.exe --version`：`v24.19.0`。
- 便携 Python 可导入 `psutil`、`Cryptodome`、`zstandard`。
- 便携 Python 加载 `wx4` 成功（`wx4 4.0.0`）。
- `engine_cli.py status` 成功识别微信安装、登录账号与进程。
- 使用便携 Node 启动 `bridge.mjs`，`/health` 返回正常。
- 使用 `RELATION_ENGINE_PYTHON` 指向便携 Python 后，`/pair/status` 返回 200，说明 Bridge 能通过内置 Python 执行 `secret-get`。
- 测试端口使用 `47654`（现有开发引擎占用 `47653`）；监听地址为 `127.0.0.1`，未暴露局域网。
- 测试用的 Bridge 已停止，没有留下重复进程。

### 体积

- `runtime/node`：88.5 MB（1 个可执行文件 + 许可证）。
- `runtime/python`：29.3 MB（639 个文件，含依赖）。
- 合计：约 **118 MB**（未压缩）。

### 仍存在的开发环境依赖

- `bridge.mjs` 未设置 `RELATION_ENGINE_PYTHON` 时仍默认 `.venv\Scripts\python.exe`；Launcher 必须始终注入该变量。
- `python313._pth` 目前按 `Relation/runtime/python` 与 `Relation/local-engine` 的相对布局写死；最终安装器必须保持该布局，或由 Launcher 改写。
- 尚未在“没有安装 Node/Python”的干净 Windows 虚拟机验证。
- 尚未通过 Bridge 完成一次真实微信导入；只验证了 Bridge → Python 调用、`engine_cli status` 和配对状态读取。
- 尚未实现单实例、退出清理、WebView2 检测和安装器。

## 14. 2026-11-29 Launcher P2 原型验证结果

本轮实现并验证了 C# + .NET 8 + WebView2 的 Launcher 原型，**未实现安装包、自动更新、托盘和设置页**。

### 技术

- `net8.0-windows` WinForms，Microsoft.Web.WebView2 `1.0.2903.40`。
- 发布：`win-x64` self-contained、`PublishSingleFile`、`IncludeNativeLibrariesForSelfExtract`。
- 用户无需安装 .NET Runtime、Node 或 Python。
- 单实例：`Local\RelationLauncher` Mutex + `Local\RelationLauncher.Activate` 事件聚焦已有窗口。
- 进程清理：Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）+ 优雅停止后按进程树终止，只作用于自己启动的 Bridge。

### 代码位置

```text
launcher/
  Relation.Launcher.csproj
  launcher.json          # frontendUrl / cloudApiUrl / enginePort
  Program.cs             # 单实例
  MainForm.cs            # WebView2、导航白名单、关闭清理
  BridgeManager.cs       # 端口探测、启动 Bridge、健康校验、停止
  LauncherConfig.cs      # 配置加载与校验
  LauncherPaths.cs       # 程序目录/用户数据目录
  LauncherLog.cs         # 日志
  NativeJob.cs           # Job Object
```

### 已验证

- 内置 Node Bridge 可启动，`/health` 返回 `engine=relation-wechat-engine`、`0.3.0`。
- 默认端口 47653 已有同身份引擎时直接复用，不启动第二个 Bridge。
- 端口被其他程序占用时记录日志并顺延端口，不终止占用进程。
- WebView2 成功加载真实云端前端（本机 `http://127.0.0.1:5173/`）。
- 第二个实例启动后立即退出，已有窗口收到激活信号。
- 正常关闭：Launcher 退出码 0，自己启动的 Bridge 停止，端口释放，无残留 Python 子进程。
- 复用的外部引擎在 Launcher 关闭后继续运行。

### 未验证 / 未实现

- 未在未安装 .NET/Node/Python 的干净 Windows 虚拟机验证（当前依赖自包含发布推测可行）。
- WebView2 缺失提示逻辑已实现，但当前机器已安装 Runtime，未实测触发。
- 未配置真实公网云端 URL；P2 使用本地开发地址，P3 起由安装向导写入云端地址，发行包不再内置开发地址。
- P2 未实现安装包（P3 已补）；自动更新、托盘、设置、代码签名仍未实现。
- 发布目录不含 runtime 与 local-engine，分发时必须放在同一根目录（P3 安装包已按此布局打包）。
- .NET 10 发布后 Launcher 单文件约 112 MiB，加 runtime 后由安装包压缩。

### 启动方式

```powershell
# 开发机直接运行（从项目根解析 runtime 与 local-engine）
& '.\launcher\publish\Relation.Launcher.exe'

# 指定端口/前端（可选）
$env:RELATION_ENGINE_PORT = '47654'
$env:RELATION_FRONTEND_URL = 'https://relation.example.com/'
$env:RELATION_CLOUD_API_URL = 'https://relation.example.com'
& '.\launcher\publish\Relation.Launcher.exe'
```

日志：`%LOCALAPPDATA%\Relation\Launcher\logs\launcher-yyyyMMdd.log`  
WebView2 用户数据：`%LOCALAPPDATA%\Relation\Launcher\WebView2`

## 15. 2026-12-04 v0.1.1 构建结果

本轮完成 .NET 10 升级与 Inno Setup 安装包制作，**未安装运行验证**，由用户手动执行。

### .NET 版本

- Launcher 目标框架：`net10.0-windows`（.NET 10 LTS）。
- 本地 SDK：10.0.404；WinForms + WebView2 架构未改。
- WebView2 包：`Microsoft.Web.WebView2 1.0.4370.26`。
- 发布：`win-x64` self-contained、单文件、未启用裁剪。
- Launcher 单文件：117,703,063 字节（112.25 MiB），文件版本 `0.1.1.0`。
- 编译仍有一条 `MSB3277`（WebView2 包内 WPF 程序集的 WindowsBase 版本冲突），不影响 WinForms 运行。

### 安装包

- Inno Setup 7.1.1（官方 GitHub Release，签名有效）。
- 产物：`dist\Relation-Setup-x64.exe`，92,967,593 字节（88.66 MiB）。
- 暂存内容：338.76 MiB，3601 个文件。
- SHA-256：`7b6735645118caec85de4d6e8036ec71cd6989076b2424d125cfe4157a7d9e3b`，同时写入 `dist\Relation-Setup-x64.exe.sha256`。
- 安装内文件清单：`SHA256SUMS.txt`（3600 条，清单文件本身不列入）。
- 品牌图标：源图 `assets\branding\relation-icon-source.jpg`，透明方形 PNG `assets\branding\relation-icon.png`，多尺寸 ICO `assets\branding\relation.ico`（16–256）。Launcher 通过 `ApplicationIcon` 嵌入，安装器通过 `SetupIconFile` 使用，桌面/开始菜单快捷方式通过 `IconFilename` 指向 Launcher，Web 使用 `web\public\favicon.ico` 等。
- 构建脚本：`installer\build.ps1`；脚本：`installer\Relation.iss`。

### 安装目录

```text
%LOCALAPPDATA%\Programs\Relation\
  Relation.Launcher.exe
  launcher.json            # 安装向导写入
  LICENSE
  THIRD_PARTY_NOTICES.md
  SHA256SUMS.txt
  licenses\                # 各组件许可证
  runtime\node\node.exe
  runtime\python\python.exe
  local-engine\bridge.mjs
  local-engine\engine_cli.py
  local-engine\credential_store.py
  local-engine\moect\wx4\
```

- `PrivilegesRequired=lowest`，默认不需要管理员权限。
- 桌面与开始菜单快捷方式，安装完成后可勾选立即启动。
- 用户数据固定为 `%LOCALAPPDATA%\Relation`，与程序目录分离。

### 配置

- 本地优先版安装向导**不要求**输入任何服务器地址。
- 安装包内置 `launcher.json`，只包含本机端口（API `47654`、微信引擎 `47653`）。
- 安装包包含 `api/`（Hono 生产构建 + 迁移 + 运行依赖）与 `web/`（Vite 生产产物）。
- 前端与 API 均为本机回环地址，不使用公网域名或 Vite 开发服务器。
- 云端模式仍可通过环境变量或开发者配置覆盖地址，但普通用户不需要配置。
- `bridge.mjs` 的 `RELATION_CLOUD_API_URL` 在本地模式指向本机 API，用于设备配对校验。

### WebView2

- 安装时检查 HKLM/HKCU 的 Evergreen Runtime 注册表版本。
- 缺失时从 `https://go.microsoft.com/fwlink/p/?LinkId=2124703` 下载微软官方引导程序，
  尝试提权静默安装；失败则提示官方页面。
- 不使用任何第三方下载地址。

### 卸载与数据

- 卸载只删除安装目录、快捷方式、`launcher.json` 与 `__pycache__`。
- 不删除 `%LOCALAPPDATA%\Relation`（数据库、日志、备份、WebView2 数据）与 Credential Manager 凭据。
- 不删除 Windows Credential Manager 中的 API Key 与配对信息。
- 本轮未提供“卸载时删除用户数据”的显式选项，因此默认始终保留。

### 许可证

- 根目录新增 `THIRD_PARTY_NOTICES.md`。
- 安装目录包含 GPL-3.0、wx4、Node.js、Python、psutil、PyCryptodomeX、zstandard、
  .NET Runtime、WebView2 SDK 的许可证文本。
- `local-engine/` 以源码安装，满足 wx4 的对应源码随二进制提供。

### 尚未解决

- 安装包未签名，SmartScreen 会提示。
- 未在未安装 .NET/Node/Python 的干净 Windows 虚拟机完成安装与运行验证。
- WebView2 缺失安装依赖网络与 UAC，未实测。
- 未实现自动更新、代码签名、卸载时可选删除用户数据。
- 构建依赖本地 `.dotnet`、`.tools\InnoSetup` 与 `runtime/`，尚未纳入 CI。
