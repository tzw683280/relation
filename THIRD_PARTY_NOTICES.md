# Relation 第三方软件与许可证声明

本文件随 Windows 安装包一起分发。安装目录中的 `licenses/` 保存了各组件许可证全文；
Relation 自身以 GPL-3.0 发布，全文见安装目录根部的 `LICENSE`。

## 1. 发行包构成

| 组件 | 位置 | 许可证 | 说明 |
| --- | --- | --- | --- |
| Relation Launcher | `Relation.Launcher.exe` | GPL-3.0 | C# / .NET 10 WinForms + WebView2，源码在本仓库 `launcher/` |
| Relation 本机 API | `api/` | GPL-3.0 | Hono + Node.js，生产构建产物随包分发，源码在本仓库 `api/` |
| Relation Web 前端 | `web/` | GPL-3.0 | React 19 + Vite 生产构建产物，源码在本仓库 `web/` |
| Relation 本机引擎 | `local-engine/` | GPL-3.0 | `bridge.mjs`、`engine_cli.py`、`credential_store.py`，以源码形式分发 |
| Moect wx4 | `local-engine/moect/` | GPL-3.0 | Windows 微信 4.x 读取工具，含 Relation 适配 |
| PGlite | `api/node_modules/@electric-sql/pglite` | Apache-2.0 | 嵌入式 PostgreSQL（WASM），本地数据持久化 |
| Hono / @hono/node-server | `api/node_modules/` | MIT | 本机 HTTP 服务框架 |
| Zod | `api/node_modules/zod` | MIT | 运行时数据校验 |
| pg | `api/node_modules/pg` | MIT | 云端 PostgreSQL 驱动（本地模式不连接云端） |
| Nodemailer | `api/node_modules/nodemailer` | MIT | 可选邮件验证码（本地模式不使用） |
| [Liquid UI](https://github.com/vwakesahu/liquid-components) | `web/licenses/liquid-ui.txt` | MIT · © 2026 Vivek Sahu | 仅适配 `use-liquid-displacement.tsx` 的镜片位移图算法，见 `web/src/components/ui/LiquidIndicator.tsx`。许可全文来自 `web/public/licenses/` |
| React / React DOM / Scheduler | `web/` 生产构建产物 | MIT | 前端界面，许可证全文见 `licenses/react-*` 与 `licenses/scheduler-*` |
| React Router | `web/` 生产构建产物 | MIT | 前端路由，许可证全文见 `licenses/react-router-*` |
| Three.js、React Three Fiber、Drei | `web/` 按需加载的画像场景 | MIT | 3D 渲染与相机交互，随前端分发的许可证见 `web/licenses/portrait-*` |
| Zustand | `web/` 生产构建产物 | MIT | 前端状态管理，许可证全文见 `licenses/zustand-LICENSE.txt` |
| Dexie | `web/` 生产构建产物 | Apache-2.0 | 读取遗留本机库并迁移旧数据，许可证全文见 `licenses/dexie-LICENSE.txt` |
| Node.js | `runtime/node/` | MIT | 官方 Windows x64 运行时，仅用于运行 `bridge.mjs` |
| Python | `runtime/python/` | PSF-2.0 | 官方 3.15.3 embed-amd64 运行时 |
| psutil | `runtime/python/Lib/site-packages/psutil` | BSD-3-Clause | 进程与系统信息 |
| PyCryptodomeX | `runtime/python/Lib/site-packages/Cryptodome` | BSD-2-Clause / Public Domain | 加密原语 |
| zstandard | `runtime/python/Lib/site-packages/zstandard` | BSD-3-Clause | zstd 解压 |
| sqlcipher3 | `runtime/python/Lib/site-packages/sqlcipher3` | zlib | QQ 本地数据库 SQLCipher 的 Python 绑定，许可证全文见 `licenses/sqlcipher3-LICENSE.txt` |
| SQLCipher | 由 sqlcipher3 扩展内置 | BSD-3-Clause | QQ 本地数据库解密，许可证全文见 `licenses/sqlcipher-LICENSE.txt` |
| .NET Runtime | 由 self-contained 发布内置 | MIT（Microsoft .NET Library 条款） | `licenses/dotnet-runtime-LICENSE.txt` |
| Microsoft WebView2 SDK | `Relation.Launcher.exe` | Microsoft 软件许可条款 | `licenses/webview2-sdk-LICENSE.txt`；运行时由系统 Evergreen 提供 |
| Inno Setup | 仅构建期使用 | Inno Setup License | 不随安装包分发可执行代码 |

QQ 读取器为 Relation 独立实现，参考了 qq-dump（MIT）、dsh-qqnt-chat-export（MIT）、QQNT_Export（GPL-3.0）和 qq-win-db-key（自定义非商用开源协议）的公开技术思路，但未复制这些项目的代码或原生库。参考仓库只克隆到产品目录外的 本地研究目录 用于学习，不进入 Relation 仓库或安装包。

QQ 读取新增随包分发 `sqlcipher3 0.6.5`（zlib 风格许可证）及其内置 SQLCipher（BSD-3-Clause）。两项许可证全文分别安装到 `licenses/sqlcipher3-LICENSE.txt` 和 `licenses/sqlcipher-LICENSE.txt`。QQ 检测复用随包分发的 psutil。源码版本和许可证见 [QQ 引擎交接](docs/QQ-ENGINE.md)。

## 2. GPL-3.0 与源码提供

发行包包含 GPL-3.0 的 `wx4`，因此按 GPL-3.0 履行以下义务：

- 安装目录中的 `LICENSE` 为 GPL-3.0 全文。
- `licenses/wx4-GPL-3.0.txt` 与 `licenses/wx4-THIRD_PARTY_NOTICES.md` 保留上游版权与声明。
- `local-engine/` 以**完整源码**形式安装，即所分发二进制对应的引擎源代码随安装包提供。
- 上游来源：<https://github.com/mofan6/Moect>，提交号见
  `local-engine/moect/UPSTREAM-REVISION.txt`（`c954e112b8501548e81d95f21cc865b935610328`）。
- Relation 自身的 Launcher 与引擎源码随项目仓库发布；发行版本对应的完整源码应与该版本标签一致。
- `wx4/reader.py` 基于 Moect v1.3.1，选择性参考 v2.0.1，修改部分继续以 GPL-3.0 提供。来源、版本及修改见 [本机引擎声明](local-engine/NOTICE.md)。

GPL-3.0 不授予任何腾讯微信相关的额外权利。用户需自行确保对本人微信数据的读取符合
适用法律与腾讯服务条款。

## 3. WebView2

- Launcher 使用系统安装的 Microsoft Edge WebView2 Evergreen Runtime。
- 安装包在检测到缺失时调用微软官方引导程序
  （`https://go.microsoft.com/fwlink/p/?LinkId=2124703`），不从第三方地址下载。
- 若安装或下载失败，安装程序会提示官方页面
  <https://developer.microsoft.com/microsoft-edge/webview2/>。
- WebView2 Runtime 本身不在本安装包内。

## 4. 运行时完整性

- 发行前对安装包生成 SHA-256，见 `Relation-Setup-x64.exe.sha256`。
- 版本固定：Node.js `v24.19.0`、Python `3.15.3`、wx4 `4.0.0`。
- 不删除运行时必需文件；许可证与声明文件随包保留。

## 5. 隐私与数据

- 联系人、聊天记录、分析报告、长期档案与待办全部保存在本机
  `%LOCALAPPDATA%\Relation\data`（PGlite 数据库文件）。
- 加密备份文件由浏览器使用独立备份密码加密；备份不包含 API Key。
- API Key 保存在 Windows Credential Manager，不进入业务数据库与备份文件。
- 卸载默认不删除 `%LOCALAPPDATA%\Relation` 用户数据与 Credential Manager 凭据。
