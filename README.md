# Relation

Relation 是 Windows 上的本地关系档案。它把你选择的微信、QQ 聊天整理成可以回看的联系人档案，数据留在这台电脑上。安装后双击打开，不需要注册，也不连接官方服务器。

## 它适合做什么

- **多种关系分开看。** 朋友、家人、同事和亲密关系都用同一套档案。微信和 QQ 按平台、账号、联系人和会话隔离，不会因为昵称相同就自动合并。
- **报告能回查。** 关系报告、人物画像和待办来自已经保存的内容。能对上的原话保留出处，推断和不确定的地方会标明。
- **顾问由你决定。** 沟通建议使用你自己的 DeepSeek、智谱 GLM、Kimi 或阿里云百炼密钥。密钥放在 Windows 凭据管理器里，不进入数据库、备份或日志。
- **换电脑靠加密备份。** 联系人、聊天和报告可以导出。换机器时用备份密码恢复，不做默认云同步。卸载不删除用户数据。

## 下载与安装

**[下载 Windows x64 安装包](https://github.com/tzw683280/relation/releases/latest/download/Relation-Setup-x64.exe)** · [SHA-256 校验文件](https://github.com/tzw683280/relation/releases/latest/download/Relation-Setup-x64.exe.sha256) · [发布说明](https://github.com/tzw683280/relation/releases/latest)

**Relation v0.1.5** 适用于 **Windows 11 25H2 或更新版本，x64，内部版本 26200 起**。双击 `Relation-Setup-x64.exe`，按向导安装，然后从开始菜单或桌面打开 Relation。Node、Python 和 .NET 运行时随包提供。缺少 WebView2 时，安装程序会引导联网安装。升级前请先导出加密备份并退出 Relation。

安装包未签名。下载后如果 Windows 提示无法运行，点击「详细信息」，再点击「保留」或「仍要运行」。请从本仓库下载，并用 PowerShell 的 `Get-FileHash .\Relation-Setup-x64.exe -Algorithm SHA256` 与同版校验文件核对。不一致时不要运行。

## 导入与分析

- **微信**支持官方 Windows 微信 4.x，随包提供 wx4 4.0.0。打开并登录微信后，在 Relation 中检测账号，再选择联系人、群聊和时间范围。具体安装包验收结果见发布说明。
- **QQ**使用本机官方 QQNT，请先登录并保持客户端开启。Relation 只在签名进程与唯一活动数据库匹配时读取。可选择好友或群聊、预览、按时间范围导入，已保存消息支持 TXT、Markdown、HTML、JSON、JSONL 和 CSV 导出。历史样本验证使用过 QQNT 9.9.37-54395。当前 9.9.33.52230 已验证客户端签名和账号目录匹配。数据库结构、账号切换和本机缓存会影响可读范围。见 [QQ 引擎](docs/QQ-ENGINE.md)。
- **AI 分析**在设置中选择 DeepSeek、智谱 GLM、Kimi 或阿里云百炼并填写自己的 API Key。Key 保存在 Windows Credential Manager，备份不包含 Key。使用分析或顾问等 AI 功能时，必要内容会发送给你选择的模型供应商。

## 数据与备份

联系人、报告和聊天保存在当前 Windows 用户目录 `%LOCALAPPDATA%\Relation\data`。可在设置的数据管理中导出加密备份，并在新电脑输入备份密码恢复。迁移前应单独保管密码和备份文件。卸载程序保留用户数据。

## 开发与许可证

前端采用 React 和 Vite，Hono 本机 API 使用 PGlite，Node Bridge 调度 Python 读取器，C# Launcher 通过 WebView2 加载界面。开发和构建见 [贡献指南](CONTRIBUTING.md) 与 [Windows 分发](docs/WINDOWS-DISTRIBUTION.md)。运行路径与安全边界见 [本地优先架构](docs/LOCAL-FIRST.md)。

Relation 采用 [GPL-3.0](LICENSE)。wx4 的源码和许可证随包提供，其余组件见 [第三方声明](THIRD_PARTY_NOTICES.md)。
