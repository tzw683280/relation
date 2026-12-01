# 安全政策

## 支持范围

安全修复面向最新发布版本与 `main` 分支。旧版本请先升级后复测。

## 私下报告

请通过 GitHub 的私密安全公告提交：

<https://github.com/tzw683280/relation/security/advisories/new>

不要公开提交包含以下内容的 Issue：

- API Key、访问令牌、备份密码或任何凭据
- 真实聊天记录、联系人信息或数据库文件
- 可直接利用的漏洞细节与复现数据

报告中请说明受影响版本、复现步骤、影响范围，以及是否涉及本机 API、微信助手、
备份加密或安装器。

## 安全边界

Relation 的正式发行版为本地优先：

- 本机 API 与微信助手只监听 `127.0.0.1`，并校验 Host、Origin 与短期会话。
- Launcher 每次启动生成随机访问令牌，不写入仓库或日志。
- API Key 保存在 Windows 凭据管理器，不进入业务数据库与加密备份。
- 聊天记录、报告与档案保存在 `%LOCALAPPDATA%\Relation\data`。

实现细节见 [docs/LOCAL-FIRST.md](docs/LOCAL-FIRST.md) 与
[local-engine/README.md](local-engine/README.md)。`docs/SECURITY.md` 为早期设计记录，
以当前代码为准。
