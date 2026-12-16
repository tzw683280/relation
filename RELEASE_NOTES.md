# Relation v0.1.3

本版包含微信和 QQ 导入、关系画像和动态、联系人独立沟通顾问记忆，以及分析结果复用。QQ 导入修复了开发页面来源、Python 3.15 命令行解析和活动账号归属判断。

## 安装

- Windows 11 25H2 或更新版本，x64，内部版本 26200 起。
- 下载同一发行版的 `Relation-Setup-x64.exe` 和 `Relation-Setup-x64.exe.sha256`。
- 安装包大小为 96,853,367 字节（92.37 MiB），未签名。
- 升级前请退出 Relation，并通过设置导出加密备份。旧数据仍使用当前 Windows 用户原有的数据目录。

```text
540ab3eee95fc527a1239f19e7317f9f4040af25122e20de3cfbe50baf0507ba  Relation-Setup-x64.exe
```

## 验证范围

在开发机 Windows 11 x64 用安装暂存目录中的运行时，已验证全新 PGlite 数据目录初始化、生产页面 HTTP 加载、Bridge 来源限制、Python 依赖和 Credential Manager 读取接口。本机微信 wx4 4.0.0 和 QQNT 9.9.33.52230 均已列出会话并读取消息样本。

尚未在干净 Windows 环境验证安装、WebView2 首次启动、升级、退出重启、卸载保留数据或付费 AI 分析。不同客户端版本下的完整历史与增量导入仍需验收。
