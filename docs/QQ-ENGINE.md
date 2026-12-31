# Relation QQ Connector

## 当前能力与历史验证范围

QQ 自动读取已从“只检测客户端”推进到真实本地读取：

- 已实现官方 QQNT 客户端检测、候选账号选择、好友及群会话和历史消息读取。曾实测 QQNT `9.9.37-54395`，不代表所有版本已适配。
- 读取前交叉检查签名进程和占用的消息库。无法唯一匹配时停止，不能据文件时间断言在线登录。
- 实测读取到：16 个好友、20 个私聊会话、7 个群、89 条私聊、5011 条群聊消息，共 5100 条可导入消息。
- 已在隔离 PGlite 数据目录完成真实导入：首次新增 27 个联系人、27 个会话、5100 条消息；再次导入 5100 条全部识别为重复。
- 已保存会话导出验证：私聊可导出 2 条，群聊分页每页 200 条。
- 未引入 NapCat、DSH 运行时或 QQ 机器人；未复制上游项目代码。

P0-P2 和 P4 已完成真实闭环；P3 的时间范围、`afterTs/afterId`、`limit` 和逐会话增量已接入 QQ 导入页；P5 复用现有关系分析引擎，本轮未执行完整 LLM 报告，需手动验收。

## 模块和数据流程

| 文件 | 职责 |
| --- | --- |
| [`qq_reader.py`](../local-engine/connectors/qq_reader.py) | 发现当前 QQNT 数据目录和 UIN，提取/缓存数据库密钥，复制主库与 WAL，读取好友、群和消息，解析 `40800` 消息体，生成 Relation 导入载荷。 |
| [`qq_probe.py`](../local-engine/connectors/qq_probe.py) | 保留的轻量检测器：验证官方 QQNT 进程、签名和版本，只返回状态，不读库。 |
| [`bridge.mjs`](../local-engine/bridge.mjs) | 回环 Bridge。`GET /qq/status` 返回真实账号状态；`GET /qq/sessions` 返回好友/群会话与消息统计；`POST /qq/payload` 支持会话、时间范围和增量游标。请求校验本机 API 令牌和回环来源。 |
| [`api/src/features/qq/routes.ts`](../api/src/features/qq/routes.ts) | `POST /api/v1/qq/import` 写入联系人、会话和消息（含头像）；`GET /api/v1/qq-assets` 只读提供本地缓存头像。 |
| [`QqImportPanel.tsx`](../web/src/features/import/QqImportPanel.tsx) | 与微信导入页一致的账号连接、会话选择/搜索/头像、真实消息预览、时间范围、逐会话导入进度和完成状态。 |
| [`messages/routes.ts`](../api/src/features/messages/routes.ts) | 复用现有 QQ 导出接口；私聊和群聊外部标识均使用数字会话 ID。 |

## 导入范围与进度

- 普通全时间导入通过 `POST /api/v1/qq/coverage` 按用户、账号、会话及类型读取当前入库数量和 SHA-256。两端按时间和数字消息 ID 排序，每条以 ASCII 的 `秒:ID\n` 参与摘要。只比较消息身份与时间，不检测同 ID 正文编辑。仅在开头连续记录完全匹配时跳过该前缀，遇到补录、删除或恢复导致不匹配时重新分页核对，入库仍按唯一键去重。
- [前端](../web/src/features/import/qq.ts) 每批最多 24 个会话，按预计消息量拆分，单批每页合计最多 5000 条。页内保持 64 位 ID 字符串，翻页按时间和 ID，完成写入后才继续。旧 localStorage 游标不再读取。指定范围和主动导入并分析不使用前缀跳过。
- [Bridge](../local-engine/connectors/qq-selection.mjs) 对载荷和媒体请求要求明确的账号和会话。空、跨账号、重复、超长或超过 200 个会话的请求直接拒绝，不截取或转为全量。合成数据测试覆盖分页、摘要和批次边界，真实客户端、恢复备份及大型群仍需实机验收。

## 账号识别

- 数据根目录：`Documents\Tencent Files`、`OneDrive\Documents\Tencent Files` 和各固定盘的 `Tencent Files`。
- 只接受数字 UIN 目录，且必须存在 `nt_qq\nt_db\nt_msg.db`；跳过“迁移/搬家/backup/QQ聊天记录”等历史目录。
- 每次读取都复用探针检查当前 Windows 用户、会话、签名和版本。只接受进程打开的唯一 nt_msg.db 与唯一候选路径匹配，若请求指定账号还需一致。导入页在重新可见时再次检测；账号变化后清空旧会话并读取新账号。读取后的 self-messages 仅为历史佐证，否则标记 open-database。
- status 的 QQ_ACCOUNT_DETECTED 只表示本机库归属，login 保持 unknown。会话响应通过结构与账号校验后显示 QQ_CONNECTED。消息正文需单独预览验证。
- 2026-12-16 在 QQNT 9.9.33.52230 上验证签名与单库匹配。开发页仅在 Vite codex 模式额外接受 http://localhost:5180。内置 Python 3.15.3 的 argparse 帮助文本需转义百分号，打包检查覆盖 format_help。

## 密钥与解密

QQNT 数据库不是普通 SQLite：

- 每个 `.db` 前 1024 字节是腾讯自定义头，头部以伪 `SQLite format 3` 开头；真实密文从 1024 字节后开始。
- 已实测参数：页大小 4096、`kdf_iter=4000`、`HMAC_SHA1`、`PBKDF2_HMAC_SHA512`，SQLCipher 4 页面格式。
- 密钥是 QQ 主进程内存中的 16 字节 ASCII 字符串。读取器扫描当前 Windows 用户的 `QQ.exe` 进程内存，优先尝试 `#` 开头候选，并用 `SELECT count(*) FROM sqlite_master` 验证。
- 密钥只保存在 Windows Credential Manager，目标名 `Relation/qq/<UIN>`；不写文件、不进数据库、不写日志。
- 首次提取需要扫描进程内存，可能需要一两分钟；之后使用缓存密钥。QQ 退出、换号或升级后缓存失效会重新提取。
- 复制数据库时主库剥离 1024 字节头，`-wal`/`-shm` 一起复制到临时目录，读取后删除临时目录；不在磁盘长期保留明文副本。

## 字段映射

| 数据 | 表/列 |
| --- | --- |
| 好友 | `profile_info.db` 的 `buddy_list`；`1000` = 内部 uid，`1002` = QQ 号；显示名取 `profile_info_v6` 的 `20009` 备注，退回 `20002` 昵称 |
| 联系人资料 | `profile_info_v6`：`1000` uid、`1002` QQ 号、`20002` 昵称、`20009` 备注 |
| 群 | `group_info.db` 的 `group_list`：`60001` 群号、`60007` 群名、`60006` 人数 |
| 群成员 | `group_member3`：`60001` 群号、`1000` uid、`20002` 昵称、`64029` 群名片 |
| 私聊 | `nt_msg.db` 的 `c2c_msg_table`：`40001` 消息 ID、`40003` 会话内序号、`40050` 时间戳、`40020` 发送者 uid、`40033` 发送者 QQ、`40013` 方向、`40800` 消息体、`40021` 对端 uid |
| 群聊 | `group_msg_table`：同上；`40021` 群号，`40020` 发送者 uid；跳过 `40050<=0` 或空消息体的系统行 |
| 消息体 | `40800` 内是 protobuf 消息段；文本段 `45002=1`/`45101`，图片 `45002=2`，文件/语音/视频/表情等映射为占位文本 |

## 外部键和入库

- 私聊联系人/会话：`qq:<UIN>:private:<对端 QQ 号>`。
- 群联系人/会话：`qq:<UIN>:group:<群号>`。
- 消息：`qq:<UIN>:<private|group>:<消息 ID>`。
- 联系人 `source='qq'`；会话 `kind='direct'|'group'`；消息保留发送者 QQ、发送者名称、是否本人、类型、正文、时间和原始元数据。
- 联系人唯一键 `(user_id, external_id, source)`；会话唯一键 `(user_id, external_id)`；消息唯一键 `(user_id, conversation_id, external_id)`。重复导入不会新增记录。
- 不修改微信读取链路，不新增数据库迁移，不给已有表加 QQ 专用列。

## 头像

- 好友头像优先取 `nt_msg.db` 的 `recent_contact_v3_table.[41110]`：QQ 自己已下载的头像文件路径。
- 没有本地文件时，使用 `profile_info_v6.[20004]` 中 QQ 资料库保存的官方头像地址（`qh.qlogo.cn`，仅允许 `qlogo.cn`/`qpic.cn` 域名，缺省尺寸补 `100`），下载后缓存；不引入额外登录、NapCat 或 DSH。
- 群头像按 `recent_contact_v3_table` 的会话名映射到唯一头像文件；`group_detail_info_ver1.[60002]` 不作为群内部 UID 使用，避免误用群主头像。
- 缓存目录 `%LOCALAPPDATA%\Relation\qq-avatars\<UIN>\`，文件名包含内部 UID 和来源版本哈希；同账号复用，换号按 UIN 隔离。
- Relation API 以 `/api/v1/qq-assets/<UIN>/<文件>` 只读提供；缺失或拉取失败时界面显示统一中性图标，不伪造头像。

## 验证记录（2026-12-07 的隔离样本）

在 2026-12-07 的本机验证：

```text
历史样本判据为 self-messages，省略账号。
好友：16，私聊会话：20，群：7
私聊消息：89，群聊消息：5011，合计 5100
隔离 PGlite 首次导入：contacts +27，conversations +27，messages +5100
第二次导入：messages 重复 5100，failed 0
私聊导出：2 条；群聊导出：200 条/页
```

测试使用 `%TEMP%\relation-qq-test2` 隔离数据目录，没有写入现有的 `%LOCALAPPDATA%\Relation\data`。真实账号读取、媒体和完整 AI 报告仍需用户在桌面版手动验收。

## 安全边界

- 只读取当前 Windows 用户、当前登录的官方 QQ；不读取其他 Windows 用户数据。
- 不获取 QQ 密码、登录令牌或无关认证凭据。
- 不把密钥、消息正文、路径或账号写入普通日志；读取器出错只返回短错误码/提示。
- 不长期保存明文数据库副本；临时目录读取后清理。
- 不下载聊天图片、文件、语音、视频等媒体；只保留类型和文字占位。
- 未使用 NapCat、DSH 或云端 QQ 服务。

## 上游研究与许可证

| 项目 | 参考内容 | 许可证/采用情况 |
| --- | --- | --- |
| [qq-dump](https://github.com/miniyu157/qq-dump) | 账号目录、`nt_msg` 字段、`40800` protobuf 解析思路 | MIT；未复制代码，独立实现 |
| [dsh-qqnt-chat-export](https://github.com/ariyflow/dsh-qqnt-chat-export) | SQLCipher 参数、密钥内存扫描、WAL 快照、群/私聊 SELECT 字段 | MIT；未复制代码，独立实现 |
| [qq-win-db-key](https://github.com/QQBackup/qq-win-db-key) | 确认 QQ 密钥由运行时交给 SQLCipher，密钥长度为 16 字节 | 自定义非商用开源协议；未复制代码或二进制 |
| [QQDecrypt](https://github.com/QQBackup/QQDecrypt) | 数据库解密背景资料 | 未复制代码 |
| QQNT_Export | 消息 protobuf 容错思路 | GPL-3.0；未复制代码 |

新增随包分发的 Python 依赖：

- `sqlcipher3 0.6.5`：zlib 风格许可证（Gerhard Häring），许可证全文安装到 `licenses/sqlcipher3-LICENSE.txt`。
- SQLCipher：BSD-3-Clause；构建时把 SQLCipher 许可证放到 `licenses/sqlcipher-LICENSE.txt`。
- 参考仓库克隆在 本地研究目录，只用于学习，不属于 Relation 仓库和安装包。

## 已保存会话与隔离

导出从 [前端导出器](../web/src/features/export/conversation-export.ts) 访问 [消息 API](../api/src/features/messages/routes.ts) 的 export-page。按用户、平台、账号、私聊或群聊及会话定位，按时间与 ID 分页。导出范围限已保存记录。支持 TXT、Markdown、HTML、JSON、JSONL、CSV。保存由本机 API 选择文件夹并写入完整文件，不走浏览器下载。历史验证包括同时间戳分页、日期边界、跨账号与未授权访问。本机文件夹选择和实际落盘仍要单独验收。

[平台过滤](../api/src/lib/platform.ts) 与联系人来源共同限定查询。微信范围兼容历史 file 数据。头像补全见 [解析器](../api/src/features/contacts/avatars.ts)，缺失时使用中性占位，不依据头像合并联系人。QQ 头像可能访问官方资源，离线可用性受缓存影响。正式与开发缓存根目录见 [API 配置](../api/src/config.ts)。

## 模块调试（仅本人授权的数据）

```powershell
# 只用状态，不提取密钥
runtime\python\python.exe local-engine\connectors\qq_reader.py status

# 真实读取私聊/群聊（首次会提取密钥）
runtime\python\python.exe local-engine\connectors\qq_reader.py read --kind private --limit 20
runtime\python\python.exe local-engine\connectors\qq_reader.py read --kind group --limit 20

# 生成完整导入载荷
runtime\python\python.exe local-engine\connectors\qq_reader.py payload --limit 50000
```

开发时可用 `--key-file` 指向临时 key 文件，仅用于本机调试；不要把 key 文件提交到仓库或放进安装包。

## 已知限制

- 当前只实测 QQNT `9.9.37-54395`；其他 QQ 版本的数据库头、SQLCipher 参数或表结构可能不同，需要按版本重新验证。
- 首次密钥提取依赖当前 QQ 进程内存；QQ 未运行、被安全软件保护或版本变更时可能失败，应显示明确错误，不要伪装成已读取。
- 多库同时打开、无法枚举文件或换号未稳定时可能无法匹配。退出登录后若客户端仍占用数据库，无法仅凭占用判断在线状态。
- 群聊部分系统/匿名消息没有发送者 uid，发送者显示为“群成员”或 QQ 号；不影响文本导入。
- 图片、文件、语音、视频只保留占位和类型，不下载媒体内容。
- 2026-12-07 实测 27 个会话中 19 个有真实头像（7 个群全部命中）；没有本机缓存且资料库无头像地址的好友使用中性默认图标。
- P5 复用现有分析引擎，但本轮未执行完整 LLM 报告；需要用户在桌面版选择导入后的 QQ 联系人手动验收。
