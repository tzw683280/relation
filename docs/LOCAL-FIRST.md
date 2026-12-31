# LOCAL-FIRST.md — 本地优先架构、数据与迁移

> 本文描述 Relation 正式发行版的本地优先架构。云端模式（PostgreSQL + 账号）仍保留在代码中，
> 用于旧部署与历史数据迁移，但不是普通用户运行所必需的。

## 1. 运行形态

```text
Relation.Launcher.exe
  ├─ 生成本机随机访问令牌（仅进程环境变量）
  ├─ 启动 runtime\node\node.exe api\dist\index.js
  │     ├─ 监听 127.0.0.1:<apiPort>（默认 47654）
  │     ├─ 按数据库版本应用 api/migrations/ 下待执行的迁移，创建本机用户
  │     ├─ 提供 /api/v1/* 业务接口
  │     └─ 提供 web/dist 静态文件与 SPA 回退
  ├─ 启动 runtime\node\node.exe local-engine\bridge.mjs
  │     └─ 按需调用 runtime\python\python.exe + wx4 读取微信
  └─ WebView2 加载 http://127.0.0.1:<apiPort>/
        └─ 注入 localStorage 令牌与微信助手地址
```

- 前端不再使用 `localhost:5173` 或任何公网地址；生产构建由本机 API 提供。
- API 与 Bridge 均只监听回环地址。
- 若已有 Relation API，Launcher 提示先退出原服务。其他端口冲突会向后查找；Bridge 仅在目标 API 地址匹配时复用，前端通过注入的地址获得实际端口。
- API 在打开 PGlite 前锁定数据目录。Launcher 退出时先等待 API 停止接收请求并关闭数据库。

## 2. 数据位置

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 业务数据库 | `%LOCALAPPDATA%\Relation\data` | PGlite（嵌入式 PostgreSQL）数据目录 |
| 恢复前快照 | `%LOCALAPPDATA%\Relation\backups` | Windows DPAPI 加密的 `.tgz.dpapi` 快照，仅供当前 Windows 用户在本机回退，保留最近 5 份新格式快照 |
| Launcher 日志 | `%LOCALAPPDATA%\Relation\Launcher\logs` | 不含聊天正文、令牌或 API Key |
| WebView2 数据 | `%LOCALAPPDATA%\Relation\Launcher\WebView2` | 登录令牌会自动重新注入 |
| API Key | Windows Credential Manager | 不进入数据库、备份或日志 |
| 微信解密缓存 | `%LOCALAPPDATA%\Relation\wechat-cache` | 由本机引擎管理 |

程序文件位于 `%LOCALAPPDATA%\Programs\Relation`。升级与卸载不修改 `%LOCALAPPDATA%\Relation`。

## 3. 本机用户与访问控制

- 所有本机业务数据归属固定 UUID `00000000-0000-4000-8000-000000000001`。
- 不同 Windows 用户的数据目录由系统 ACL 隔离，互不可见。
- 本机 API 仍要求 Bearer 令牌：Launcher 每次启动生成 32 字节随机令牌，通过环境变量注入，
  再写入 WebView2 页面的 `localStorage`。命令行、URL、日志中都不出现令牌。
- API 额外校验 `Host` 必须是回环地址，并拒绝白名单之外的 `Origin`。
- 云端账号与会话代码保留在云端模式，本地模式不写 `sessions` 表。

## 4. 加密备份与跨设备恢复

格式：RCBK v1（`relation-account-backup-*.rcbk.json`）。

- KDF：PBKDF2-SHA256，600,000 次迭代，16 字节随机盐。
- 加密：AES-256-GCM，随机 IV，附加认证数据 `RCBK|payload|1`。
- 完整性：密文 SHA-256 记录在文件头；解密后再次校验结构与账号一致性。
- 版本：文件头 `formatVersion: 1` 与 `schemaVersion`。
- 备份密码独立于 AI API Key，至少 8 个字符；密码不发送给服务器，也不写入日志。
- 备份内容：联系人、会话、消息、导入批次、分析项目/会话、报告、长期档案、阶段、
  人物风格、顾问历史、反馈、待办、设置与覆盖关系。
- 明确排除：API Key、Credential Manager、设备配对凭据、临时进程状态与运行时缓存。

恢复语义：

1. 浏览器内解密并预览（记录数、联系人、创建时间、schema 版本）。
2. 本机 API 在写入前创建 DPAPI 加密快照，失败则停止恢复。旧 `.tgz` 快照仍保留原样；跨设备请使用 RCBK 文件。
3. 单事务合并写入：同 ID 以备份为准，现有但备份中不存在的记录保留；失败整体回滚。
4. 恢复后返回联系人/会话/消息/报告/档案/待办数量，用于人工核对。
5. 本机账号 ID 在所有设备一致，因此同版本备份可直接跨设备恢复。

## 5. 从旧云端版本迁移

旧版本数据保留在 PostgreSQL 中，本仓库不会删除或修改它。

1. 在旧版前端导出账号加密备份（同一 RCBK v1 格式）。
2. 安装新版 Relation，打开「数据管理 → 导入备份恢复」。
3. 备份账号 ID 与本地固定 ID 不同时，界面会要求勾选「我确认将该备份导入本机」，
   服务端仅在本地模式且显式 `allowAccountRebind: true` 时接受；云端模式仍拒绝跨账号恢复。
4. 恢复为合并写入，可多次执行；完成后继续增量导入新聊天记录。

如果需要保留旧云端服务作为过渡，可继续部署云端模式；两种模式的数据结构一致。

## 6. 安全边界

- 本机 API 不是任意本机进程可访问的开放接口：需要 Launcher 注入的随机令牌。
- 微信读取只读，不修改微信数据目录；`wx4` 按 GPL-3.0 分发。
- AI 分析会把必要的聊天片段发送给用户选择的模型服务商，这是唯一的必需外发数据。
- 本地数据库本身不做磁盘级加密；依赖 Windows 用户目录权限。需要防止设备丢失时，
  请启用 BitLocker 等系统级磁盘加密。
- 聊天正文、报告、待办等敏感字段使用本机数据密钥做列级加密。Windows 本机 API 启动后发现历史明文时，先在数据目录的 `backups/` 下生成 `encryption-snapshot-*.json.gz.dpapi`。快照只供同一 Windows 用户本机回退，沿用原格式，保留最近 5 份。
- DPAPI 通过二进制管道写入临时文件，回读解密与原始压缩包逐字节一致后才发布快照。失败时不开始字段更新。迁移按批开启事务，比较写入前的原值并校验每条写入的密文。校验失败则回滚当前批次，重启后继续处理剩余明文。排查时检查启动警告及 `field_encryption_migrate_failed`，不要关闭加密、删除密钥或跳过快照。

## 7. 已验证与待验证

以下为早期版本的验证记录，不代表新迁移、当前源码或新安装包已完成验收。

- PGlite 可执行当时版本的迁移；`/health`、`/auth/me`、联系人、设置、待办、配对码、
  全量导出与事务恢复在本机模式下返回正确结果。
- 恢复会生成本机数据库快照，跨账号重绑定需显式确认。
- 本机 API 提供 `web/dist` 静态文件、SPA 回退和 `/api` 404 隔离。
- 非回环 Host 与不受信任 Origin 被拒绝；错误令牌返回 401。
- 打包后的 `runtime/node` + `api/dist` + `web/` 目录结构可独立启动。
- 历史构建产物（不代表当前源码已重新打包）：`dist\Relation-Setup-x64.exe`。

需要人工验证：

- 在干净 Windows 环境安装、启动、卸载，确认用户数据与 API Key 保留。
- 真实微信读取与增量导入。
- 真实模型分析、报告与长期档案。
- 两台电脑之间的加密备份恢复。
- WebView2 缺失时的官方引导程序安装流程。
