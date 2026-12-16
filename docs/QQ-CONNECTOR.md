# Windows 官方 QQNT 接入研究与当前能力

当前实现、导出接口和后续接入条件维护在 [QQ 引擎交接](QQ-ENGINE.md)。

参考源码：[dsh-qqnt-chat-export `03e21bf`](https://github.com/ariyflow/dsh-qqnt-chat-export/tree/03e21bf0d2ace887b519fb66f3607132405cb1ff)。本次仅在 Relation 桌面版「导入 → QQ」开放客户端检测。该入口打开后自动检查当前 Windows 会话，也可手动重新检测。它不会要求 QQ 凭据、安装 DSH 或启动机器人服务。

## 参考项目的边界

| 部分 | 源码观察 |
| --- | --- |
| DSH 宿主层 | `index.js` 注册工具，`web.js` 处理网页与接口，`runners.js` 启动 Python 子进程。网页、任务调度、模型工具和模型组件属于宿主集成。 |
| 独立 Python 读取层 | `scripts/qqnt_export.py` 查找账号目录、处理 SQLCipher 源库并归一化群聊和私聊。`scripts/qqnt_query.py` 构建和查询本地索引。脚本本身不依赖 DSH 进程，仍需要能访问加密数据的密钥和匹配的数据库驱动。 |
| Windows 账号识别 | 可发现默认数据目录和历史账号，支持指定账号；未指定时部分路径选消息库最大的账号。这个启发式无法证明该 UIN 属于当前登录的 QQ 会话。 |
| 密钥、数据库和 WAL | 参考项目从登录客户端的进程内存获取 QQ 数据库密钥，并保留本机缓存。数据库是带腾讯自定义封装的 SQLCipher。为补齐尚未进入主库的新消息，脚本对主库和 WAL 取得副本并检查来源是否在复制过程中变化，在副本中完成恢复与查询。只读主库可能漏读最新消息。 |
| 索引与增量 | 参考项目构建旁路明文 SQLite 索引，使用 FTS5 trigram，按账号缓存。后续使用来源游标和数量校验追增量，发生回溯或删除时可退回重建。查询对已索引消息支持会话、时间、分页和证据引用。 |
| 媒体 | `scripts/qqnt_media.py` 解析消息段并关联本机资源。缓存可能缺失。OCR、语音转写与向量检索是独立的可选处理链，和基本读取无关。 |

## Relation 当前行为

- 在现有 Node Bridge 内启动便携 Python 探针，验证当前 Windows 会话与用户、QQ 可执行文件的腾讯签名和 QQNT 版本。它不启动、注入、暂停或终止 QQ。探针和它启动的签名检查由现有 Bridge 与 Launcher 进程树管理。
- 仅在确认官方客户端正在运行后，检查当前 Windows 用户默认文档目录里是否有 NTQQ 数据库候选。只看文件元数据、跳过重解析点，不打开数据库、不报告路径或 UIN。自定义数据目录不在本轮检测范围。
- 本机状态接口使用现有桌面 API 令牌，通过回环 API 验证；浏览器来源须匹配本机 Relation。不需要微信配对，没有新增端口或单独服务。
- 目前无可信的当前登录 UIN，也没有经确认的授权消息读取入口。账号状态明确显示为未知，QQ 不会写入联系人、消息、索引或报告。现有 Relation 数据模型可以在可信消息源接通后按 `qq`、UIN、会话和源消息 ID 隔离，并复用现有证据、分析和备份。
- 合适的接续方案是经腾讯支持的本机账号与消息接口。若客户端版本提供包含来源标识的官方导出，亦可另行评估为显式导入选项；它不等价于实时自动读取。

## 许可证审查

- 参考项目根许可证和包声明均为 [MIT](https://github.com/ariyflow/dsh-qqnt-chat-export/blob/03e21bf0d2ace887b519fb66f3607132405cb1ff/LICENSE)。若以后复制其代码，须保留版权及 MIT 文本。本次独立编写探针。
- 参考项目核心 Python 依赖 `sqlcipher3-wheels` 声明 [zlib/libpng](https://pypi.org/project/sqlcipher3-wheels/)，[SQLCipher 社区源码](https://raw.githubusercontent.com/sqlcipher/sqlcipher/master/LICENSE.md) 是 BSD 三条款式许可。二进制 wheel 仍须核对实际包含的 SQLCipher、加密库及版权文件，不能用绑定层许可代替；商业版另按其条款。
- `pyzipper` 是 [MIT](https://pypi.org/project/pyzipper/)，用于密码 ZIP。媒体识别和向量组件及模型权重需分别审查。本次没有纳入这些包、原生库或模型。
- 新探针只用 Python 标准库、Windows 签名 API 的系统命令与 Relation 已分发的 [psutil（BSD-3-Clause）](https://pypi.org/project/psutil/)。Moect wx4 的 GPL-3.0 分发义务继续适用。
