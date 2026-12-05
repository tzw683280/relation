# Relation v0.1.2 发布说明

- 微信助手仅复用指向当前本机 API 的 Bridge，避免沿用旧服务地址导致微信导入失败。
- 本机数据库增加目录锁。Launcher 退出时先等待 API 处理完请求并关闭数据库。
- 备份导出读取同一事务中的数据。恢复前生成 Windows DPAPI 加密快照，创建失败时停止恢复。跨设备备份继续使用 RCBK v1。
- 数据管理归拢旧版迁移入口，修正待办表单和截止时间显示，并按页面加载前端代码以缩小首页体积。

Windows x64 安装包 `Relation-Setup-x64.exe` 为 93,011,275 字节（88.70 MiB），随附 `Relation-Setup-x64.exe.sha256`。

```text
b40a61251b61a76379dd749fdf95ec132625bd2a84c48453ea6411b59d9f5dd3  Relation-Setup-x64.exe
```

升级前请完全退出 Relation。如需保留一份独立副本，可先从「数据管理」导出加密备份。新版继续使用原来的本地数据目录，无需重新导入历史记录。安装包未签名。

---

# Relation v0.1.1 发布说明

本次为正式版本更新，重点是全新的 Relation 品牌图标与安装包重建。功能、数据库结构、迁移和本地数据格式保持不变。

## 下载

| 文件 | 说明 |
| --- | --- |
| `Relation-Setup-x64.exe` | Windows 10/11 x64 安装包（88.66 MiB，92,967,593 字节） |
| `Relation-Setup-x64.exe.sha256` | SHA-256 校验文件 |

```powershell
Get-FileHash .\Relation-Setup-x64.exe -Algorithm SHA256
Get-Content .\Relation-Setup-x64.exe.sha256
```

当前版本的 SHA-256：

```text
7b6735645118caec85de4d6e8036ec71cd6989076b2424d125cfe4157a7d9e3b  Relation-Setup-x64.exe
```

安装包未做代码签名，Windows SmartScreen 可能提示；请先核对上面的哈希。

## 本次更新

- **新版品牌图标**：Launcher 可执行文件、安装程序、桌面快捷方式、开始菜单快捷方式、卸载入口和 Web favicon 全部使用新图标。
- **重新构建安装包**：前端、本机 API、Launcher、内置 Node/Python 运行时与 wx4 微信读取引擎均按当前源码重新构建。
- **版本号更新**：`0.1.0` → `0.1.1`；Launcher 文件版本同步为 `0.1.1.0`。
- **数据结构不变**：没有新增或修改数据库迁移，原有数据库、报告、联系人档案和备份可直接继续使用。
- **升级方式明确**：先卸载旧版，再安装新版；用户数据与 API Key 均保留。

## 从 v0.1.0 升级

1. 完全退出旧版 Relation。
2. 通过 Windows“应用”或旧安装目录的 `unins000.exe` 卸载旧版。
3. 确认 `%LOCALAPPDATA%\Relation` 仍然存在，不要手动删除。
4. 安装新版到默认目录 `%LOCALAPPDATA%\Programs\Relation`。
5. 启动后直接读取原数据库；Windows Credential Manager 中的 API Key 继续生效，不需要重新配置。

卸载程序只删除程序文件，不删除 `%LOCALAPPDATA%\Relation` 下的数据库、日志、备份和微信缓存，也不会删除 Credential Manager 中的凭据。

## 兼容性

- 从 v0.1.0 升级不需要重新导入数据，也不需要重新配置 API Key。
- 微信读取兼容性仍取决于本机微信 4.x 的具体版本，不承诺覆盖所有版本。
- 安装包仍然只支持 Windows 10/11 x64，并要求 Microsoft Edge WebView2 Runtime（安装器会在缺失时引导安装）。

---

# Relation v0.1.0 发布说明（历史版本）

首个公开版本。Relation 是一款 **Windows 本地优先的 AI 关系分析工具**：读取本机微信聊天记录，
在自己的电脑上保存联系人、聊天正文、分析报告与长期关系档案，不需要注册账号或连接官方服务器。

## 下载

| 文件 | 说明 |
| --- | --- |
| `Relation-Setup-x64.exe` | Windows 10/11 x64 安装包（87.86 MiB） |
| `Relation-Setup-x64.exe.sha256` | SHA-256 校验文件 |

```powershell
Get-FileHash .\Relation-Setup-x64.exe -Algorithm SHA256
Get-Content .\Relation-Setup-x64.exe.sha256
```

当前版本的 SHA-256：

```text
53378e1042bf1e2c1a00cf9f04ba4ee6e48bec35b5790364cc28385ff3f6ae26  Relation-Setup-x64.exe
```

安装包未做代码签名，Windows SmartScreen 可能提示；请先核对上面的哈希。

## 主要功能

- **完全本地运行**：安装包内置 Node、Python、本机 API、生产前端与微信读取引擎，
  不需要安装 Node.js、Python、.NET 或 Docker。
- **免注册免登录**：首次启动直接进入主界面，数据归属当前 Windows 用户。
- **本地数据持久化**：嵌入式 PostgreSQL（PGlite），数据库文件位于
  `%LOCALAPPDATA%\Relation\data`。
- **微信导入**：连接本机微信 4.x，读取并导入聊天记录；支持按时间段增量导入。
- **AI 关系分析**：阶段检测、关系报告、历史报告整合、长期关系档案、人物风格与待办。
- **自带模型 Key**：DeepSeek、智谱 GLM、Kimi、阿里云百炼等模型由用户自行配置；
  API Key 保存在 Windows Credential Manager，不进入数据库与备份。
- **加密备份与跨设备恢复**：导出 RCBK v1 加密备份（PBKDF2-SHA256 600k + AES-256-GCM），
  在新电脑安装后导入即可恢复；备份密码独立于 API Key。
- **数据可带走**：卸载默认保留用户数据与凭据。

## 系统要求

- Windows 10/11 x64。
- Microsoft Edge WebView2 Runtime（安装程序会在缺失时引导安装）。
- 安装并登录 Windows 微信 4.x（仅微信导入需要）。
- 至少一个受支持模型服务商的 API Key（AI 分析需要联网；其余功能本地运行）。

## 隐私

- 聊天记录、报告与档案保存在本机，不上传官方服务器。
- API Key 只保存在本机 Windows Credential Manager。
- AI 分析会把必要的聊天片段发送给用户选择的模型服务商。
- 详见仓库中的 `docs/LOCAL-FIRST.md` 与 `THIRD_PARTY_NOTICES.md`。

## 已知限制

- 安装包未签名，且尚未在干净虚拟机完成完整的安装/卸载验收。
- 微信读取依赖 `wx4` 与本机微信 4.x 版本，不承诺覆盖所有版本。
- 本地数据库为单实例写入；不支持多个进程同时打开同一数据目录。
- 报告生成只能停止，不能从中途暂停；顾问与风格任务不支持断点续跑。
- 媒体、朋友圈、收藏不在读取范围。

## 许可证

Relation 以 GPL-3.0 发布，见仓库根目录 `LICENSE`。
`local-engine/moect/wx4` 按 GPL-3.0 分发，对应源码随安装包与仓库提供；
第三方组件与运行时许可证见 `THIRD_PARTY_NOTICES.md` 及安装目录 `licenses/`。
