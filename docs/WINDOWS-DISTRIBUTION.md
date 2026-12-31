# Windows 分发方案

## 正式支持范围（2026-12-15）

最低 Windows 11 25H2 x64（Build 26200）。按[微软发行信息](https://learn.microsoft.com/windows/release-health/windows11-release-information)采用家庭版、专业版和企业版共同支持的基线。24H2 企业版和 LTSC 不单设例外。排除 Windows 10、Server、ARM64 和 32 位系统。每次发布前复核生命周期，系统门槛不代表每个版本已逐一实测。

Inno Setup 在写入前检查 MinVersion、x64os 和工作站类型。缺少 WebView2 时使用微软引导程序按当前用户安装，失败或拒绝时阻止继续。静默部署须检查退出码和日志。已发布的旧安装器不会自动获得这些检查。

## 1. 决策

- 继续使用当前 `local-engine/moect/wx4` 读取微信。
- QQ 使用同一 Bridge 和便携 Python 提供账号候选、会话及历史读取，复用本机 API 导入和导出。发行包需包含 sqlcipher3 及其许可。多账号与版本限制见 [QQ 引擎](QQ-ENGINE.md)。
- 接受 GPL-3.0，并履行对应源码、许可证和第三方声明义务。
- 保留 Node Bridge + Python Engine 架构。
- 不重写 `bridge.mjs`，不把 Bridge 移植到 Python。
- 不把自主微信读取引擎作为 Launcher 或 Windows 发布的前置条件。
- 旧云端部署独立维护，Windows 用户无需另装 PostgreSQL。

## 2. 发行与启动

[构建脚本](../installer/build.ps1) 发布 win-x64 自包含 .NET 10 WinForms Launcher，暂存 API 构建与依赖、迁移、React 静态资源、Bridge、Python 源码和 Node/Python 运行时，再执行运行时检查与 Inno Setup 编译。安装包不包含开发 .venv。运行时准备见第 13 节。

Launcher 通过 launcher.json 取得默认端口，实际监听以本次启动结果为准。检查回环 API 及数据库、Bridge 目标 API 和 WebView2 的实际页面渲染。生产资源应返回正确的 JavaScript MIME 类型。若脚本返回 HTML 或出现 Unexpected token '<'，先核对正在运行的 Launcher 版本与 RELATION_WEB_ROOT。旧二进制不会因源码更新而自动升级。

## 历史选型资料（原第 2–5 节）

以下为早期方案与候选布局，含未采用的 Tauri、远程下载和 PyInstaller。不得用作当前打包步骤。

### 2. 原型依赖链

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
- Bridge 已支持 `RELATION_ENGINE_PYTHON` 环境变量，现行默认优先使用项目便携 Python。
- `RELATION_ALLOWED_ORIGINS`、`RELATION_CLOUD_API_URL`、`RELATION_ENGINE_PORT`、`RELATION_ENGINE_NAME` 由 Launcher 注入。
- API Key 和本机配对绑定仍在 Windows Credential Manager。
- 现行安装包包含本机 API、PGlite 和 React 生产资源。

## 3. 历史候选架构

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

把 Python 3.15.3 运行时、`engine_cli.py`、`moect/wx4` 和依赖放入 runtime：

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

1. 检查系统、架构与 WebView2，按当前用户安装。
2. Launcher 使用随包运行时启动本机 API 和 Bridge，WebView2 打开本机前端。
3. 退出时关闭自有服务。用户数据保留在 %LOCALAPPDATA%\Relation。

## 8. 更新与回滚

首版可以只做手动更新，但结构上预留：

- 版本化 runtime 目录；
- 签名更新清单；
- 下载后 SHA-256 校验；
- 启动失败回滚旧目录；
- 保留 `%LOCALAPPDATA%\Relation` 和 Credential Manager 数据。

首版不要求实现完整自动更新系统。

## 9. 历史选型体积估算（不代表当前安装包）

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
- 核对随包分发的 Node.js、Python、.NET、WebView2 SDK、SQLCipher 和其他组件的许可证与必要声明；
- 不把 GPL 代码宣称为自主实现；
- 不使用 Moect 的安装器/更新器代码冒充自主实现。

根目录 [LICENSE](../LICENSE) 与 [local-engine/NOTICE.md](../local-engine/NOTICE.md) 已存在，但仅有 LICENSE 文件不等于完成全部分发义务。

## 11. 已知风险与验收

便携 Python 及其原生扩展必须匹配 ABI 和架构。前端连通不代表 Bridge 已获授权。QQ 和微信需分别实测受支持的客户端。WebView2 缺失时联网安装可能失败。正式安装、升级、卸载、签名与数据保留以候选安装包的实际结果为准。

## 12. 发布入口

从仓库根目录运行 `powershell -ExecutionPolicy Bypass -File installer\build.ps1`。仅在明确要求打包时执行。核对暂存清单、许可证和安装包校验值，发布需单独获得授权。

## 13. 便携运行时

2026-12-15 的隔离验证记录覆盖本机 Windows 11 Build 26300、中文及特殊字符路径、内置 Python 原生模块、启动器测试副本、API 数据库健康、Bridge 调用 Python、测试凭据读写、WebView2 导航与测试进程退出。未验证干净系统、真实聊天和最终发布包。

在项目根目录执行以下构建机命令。目标 runtime/python 必须尚不存在。升级时先在同一层级的临时目录准备，验证后将旧版本备份至 runtime 以外，再切换。不要合并两个 ABI 的目录。

    python installer/prepare-python.py
    runtime\python\python.exe -B installer/check-runtime.py

- 使用官方 Python 3.15.3 embed-amd64 及 PyPI Windows x64 wheel，下载和复用缓存均验证 SHA-256。python315._pth 只引用相对路径。无需最终用户安装 pip。
- psutil 7.2.2、pycryptodomex 3.24.2、zstandard 0.26.0（原生后端）、sqlcipher3 0.6.5、项目内 wx4 4.0.0。Node.js v24.19.0 win-x64。
- Bridge 默认优先使用随包解释器，开发可显式配置 RELATION_ENGINE_PYTHON。构建脚本在暂存区再检查 Python 原生库与 Node Bridge。
- 发布前仍需在干净系统测试首次安装、WebView2 缺失、旧版升级、真实微信与 QQ、卸载后数据保留。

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

## 15. 历史构建记录（2026-12-04，v0.1.1）

当前公开安装包和校验值以 [最新 GitHub Release](https://github.com/tzw683280/relation/releases/latest) 及 [发布说明](../RELEASE_NOTES.md) 为准。以下数据保留用于追溯旧构建。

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
- 品牌图标使用同一张产品图：源图 `assets\branding\relation-icon-source.jpg`，方形 PNG `assets\branding\relation-icon.png`，多尺寸 ICO `assets\branding\relation.ico`（16–256）。Launcher 通过 `ApplicationIcon` 嵌入，安装器通过 `SetupIconFile` 使用，桌面和开始菜单快捷方式指向 Launcher。界面左上角、浏览器图标分别使用 `web\public\relation-mark.png` 与 `web\public\favicon.ico`。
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

- 安装包未签名。Windows 若提示无法运行，点开「详细信息」，再选择「保留」或「仍要运行」。
- 未在未安装 .NET/Node/Python 的干净 Windows 虚拟机完成安装与运行验证。
- WebView2 缺失安装依赖网络与 UAC，未实测。
- 未实现自动更新、代码签名、卸载时可选删除用户数据。
- 构建依赖本地 `.dotnet`、`.tools\InnoSetup` 与 `runtime/`，尚未纳入 CI。
