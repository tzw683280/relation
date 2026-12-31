# Relation

Relation 是一款 Windows 本地关系档案工具。它将你选择的微信、QQ 聊天整理成联系人档案、关系报告和可追溯的证据，也提供人物画像、沟通顾问和待办提取。安装后无需注册。

## 下载与安装

从 [GitHub Releases](https://github.com/tzw683280/relation/releases/latest) 下载 `Relation-Setup-x64.exe` 和同一版本的 `Relation-Setup-x64.exe.sha256`。在 PowerShell 中用 `Get-FileHash .\Relation-Setup-x64.exe -Algorithm SHA256` 核对哈希。安装包未签名。Windows 若提示无法运行或发布者未知，点开「详细信息」，再选择「保留」或「仍要运行」。

当前正式版为 **v0.1.4**。安装要求为 **Windows 11 25H2 或更新版本，x64，内部版本 26200 起**。需要 Microsoft Edge WebView2 Evergreen Runtime。缺少该组件时，安装程序会启动微软官方安装流程。Node、Python 与桌面启动器需要的 .NET 运行时随安装包提供。

## 导入与分析

- **微信**支持官方 Windows 微信 4.x，随包提供 wx4 4.0.0。打开并登录微信后，在 Relation 中检测账号，再选择联系人、群聊和时间范围。具体安装包验收结果见发布说明。
- **QQ**使用本机官方 QQNT，请先登录并保持客户端开启。Relation 只在签名进程与唯一活动数据库匹配时读取。可选择好友或群聊、预览、按时间范围导入，已保存消息支持 TXT、Markdown、HTML、JSON、JSONL 和 CSV 导出。历史样本验证使用过 QQNT 9.9.37-54395。当前 9.9.33.52230 已验证客户端签名和账号目录匹配。数据库结构、账号切换和本机缓存会影响可读范围。见 [QQ 引擎](docs/QQ-ENGINE.md)。
- **AI 分析**在设置中选择 DeepSeek、智谱 GLM、Kimi 或阿里云百炼并填写自己的 API Key。Key 保存在 Windows Credential Manager，备份不包含 Key。使用分析或顾问等 AI 功能时，必要内容会发送给你选择的模型供应商。

## 数据与备份

联系人、报告和聊天保存在当前 Windows 用户目录 `%LOCALAPPDATA%\Relation\data`。可在设置的数据管理中导出加密备份，并在新电脑输入备份密码恢复。迁移前应单独保管密码和备份文件。卸载程序保留用户数据。

## 开发与许可证

前端采用 React 和 Vite，Hono 本机 API 使用 PGlite，Node Bridge 调度 Python 读取器，C# Launcher 通过 WebView2 加载界面。开发和构建见 [贡献指南](CONTRIBUTING.md) 与 [Windows 分发](docs/WINDOWS-DISTRIBUTION.md)。运行路径与安全边界见 [本地优先架构](docs/LOCAL-FIRST.md)。

Relation 采用 [GPL-3.0](LICENSE)。wx4 的源码和许可证随包提供，其余组件见 [第三方声明](THIRD_PARTY_NOTICES.md)。
