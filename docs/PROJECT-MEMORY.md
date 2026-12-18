# Relation 项目记忆

当前事实基准为 2026-12-16 工作区源码。查找规则见 [AGENTS.md](../AGENTS.md)，设计理由见 [DECISIONS.md](DECISIONS.md)。源码支持、实测结果和已发布安装包是三种不同状态。

## 1. 产品定位

面向希望理解日常互动、维护朋友、家庭、工作或亲密关系的 Windows 用户。用户授权导入本机聊天，查看可追溯的关系分析、人物画像和变化，结合沟通顾问与待办行动。正式版无需官方账号、服务器或域名。离线可管理本机数据，模型调用需网络与用户自备密钥。跨设备靠加密备份恢复，不做默认云同步。保留旧部署与迁移兼容，放弃强制云端、重复登录和独立机器人服务。

## 2. 当前技术架构

- [React / TypeScript / Vite](../web/package.json) 负责界面和分析编排。[开发脚本](../web/scripts/dev-codex.mjs) 在 web/ 运行 npm run dev:codex，前端 localhost:5180，API 127.0.0.1:47654，Bridge 127.0.0.1:47653。先复用可用环境，脚本要求前端、API 端口空闲，检查 Bridge 的 apiOrigin。普通 Vite 预览不具备完整本机授权。
- [Launcher](../launcher/LauncherPaths.cs) 使用 .NET 10 WinForms 与 WebView2，正式版由 [Hono](../api/src/app.ts) 提供 React 生产资源。[本机连接层](../api/src/db/local.ts) 使用 PGlite，版本演进见 [SQL 迁移](../api/migrations/)。云端 PostgreSQL 是旧部署选项。正式数据默认位于 %LOCALAPPDATA%/Relation/data，开发默认 dev-data，实际以 RELATION_DATA_DIR 为准。
- [Node Bridge](../local-engine/bridge.mjs) 调度 Python 子进程，微信走 [engine_cli.py](../local-engine/engine_cli.py) 和 wx4，QQ 走 [独立读取适配器](../local-engine/connectors/qq_reader.py)。两者复用运行环境。安装和 ABI 见 [Windows 分发](WINDOWS-DISTRIBUTION.md)。源码变更不会更新已安装程序。
- 排障时区分 API /health 的 db、Bridge /health 的 apiOrigin、配对与会话授权及实际业务请求。WebView2 导航完成后仍需确认 React 挂载。日志位于 %LOCALAPPDATA%/Relation/Launcher/logs。授权失败不直接归因于代理或 wx4。

## 3. 核心业务

| 业务 | 规则与代码入口 |
| --- | --- |
| 平台与联系人 | [平台状态](../web/src/store/usePlatformStore.ts) 与 [API 过滤](../api/src/lib/platform.ts) 共同约束。微信范围兼容旧 file 来源，QQ 按账号、会话类型和会话 ID 区分。无联系人通用记录另行处理。头像缺失用中性占位，按 [头像模块](../api/src/features/contacts/avatars.ts) 补全。 |
| 导入 | [微信任务](../web/src/features/import/import-runner.ts) 和 [QQ 导入](../web/src/features/import/QqImportPanel.tsx) 选择会话和范围，预览后写入本机。QQ 全时间按账号与会话保存时间和 ID 游标，指定范围不推进全量游标。导出只覆盖已保存消息。文件解析见 [导入规范](IMPORT-SPEC.md)。 |
| 基线与增量 | [联系人分析](../web/src/features/analysis/ContactReportDialog.tsx) 调用 [覆盖查询](../api/src/features/analysis/routes.ts)，按配置、时间范围、消息 ID 和失效记录找待处理消息。无新增直接返回。analysis_sessions 游标用于续读，analyzed_message_ids 和已完成任务等用于判断覆盖，不能只看时间。有意全量重新分析保留原语义。 |
| 报告与证据 | [执行器](../web/src/features/analysis/engine.ts) 保存阶段记忆、草稿和分析状态。[报告接口](../api/src/features/reports/routes.ts) 按任务关联报告。增量综合历史有效观察与本次证据，保留旧报告。事实须能核对来源、时间与原始消息，推断和未确定项分开。 |
| 顾问 | [对话](../web/src/features/advisor/AdvisorWorkbench.tsx) 关联历史或上传报告，融合人物背景，保留用户目标与反馈。按用户、联系人和工作区版本隔离。历史对话共享本联系人记忆，保存重试使用已返回结果。 |
| 待办 | [扫描面板](../web/src/features/todos/ScanPanel.tsx) 由用户选择对象和范围，AI 建议进入候选，依据校验后由用户确认、修改或忽略。候选不能自动等同正式待办。 |

## 4. 安全与隐私

[本地架构](LOCAL-FIRST.md) 与 [安全规范](SECURITY.md) 为入口。安装目录和用户数据分离。PGlite 目录不等于整库磁盘加密。Bridge 经 [凭据适配](../local-engine/credential_store.py) 使用 Windows Credential Manager，API Key、配对凭据不进入备份或日志。正式 API 使用启动令牌，Bridge 校验回环来源和对应授权。保持账号、联系人和证据归属，聊天资料仅在用户授权的指定功能中发给选定模型。

可携带 RCBK 备份与当前 Windows 用户的 DPAPI 回退快照用途不同。[恢复接口](../api/src/features/backup/routes.ts) 先创建快照，失败则停止。同 ID 合并可能覆盖既有值，迁移与删除前核对归属、明确授权并保留回退路径。禁止用重建用户库排障。

## 5. AI 与成本

[供应商适配](../web/src/features/analysis/provider.ts) 复用 DeepSeek、智谱 GLM、Kimi、阿里云百炼。报告与顾问分开选模型，切换不搬用不兼容任务的记忆。保持用户选择和 [预算策略](../web/src/features/analysis/model-params.ts)。分析重点随任务保存，改变重点或配置需重新核对匹配范围。

短输入可直接生成，长输入分批阅读再综合，超限分层合并。使用 [历史上下文](../web/src/features/analysis/contact-history.ts) 和 [请求指纹](../web/src/features/analysis/reuse.ts)，不靠模型判断重复。完整输入和证据优先。未知计费不能当作零，已存草稿优先恢复保存。顾问正常对话复用一次响应提取记忆。统计边界与修复规则见 [分析流程](AI-PIPELINE.md)。

## 6. UI 与品牌

温暖、专业、简洁，面向多种关系。当前 [样式入口](../web/src/index.css) 使用浅色，深色主题未作为现行切换能力，保留历史设计资料。微信和 QQ 各自管理，共享界面规范。画像、雷达和时间线按真实数据展示，保留已验收的探索和证据入口。减少重复提示和装饰操作，缺少数据时说明范围。

## 7. 状态与验收

| 状态 | 事实及下一步 |
| --- | --- |
| 已实现 | [本机 API](../api/src/index.ts)、[Launcher](../launcher/MainForm.cs)、[导入与导出](QQ-ENGINE.md)、[分析与恢复](AI-PIPELINE.md) 已有实现。 |
| 已验证 | 本次 [引擎测试](../web/src/features/analysis/engine.test.ts) 与 [参数测试](../web/src/features/analysis/model-params.test.ts) 共 49 项通过，使用模拟响应。此前隔离运行和 QQ 样本验证见专业文档，不能外推为所有系统已通过。 |
| 已实现但待用户验收 | 在真实客户端验收微信和 QQ 来源、会话隔离、证据、导出、报告、顾问及跨设备恢复。详见 [QQ 限制](QQ-ENGINE.md) 和 [备份](LOCAL-FIRST.md)。 |
| 开发中 | [分析用量](../api/src/features/analysis/calls.ts) 有已接入阶段的回执，尚无全部功能的可核实账单。 |
| QQ 本机连接 | [QQ 账号识别](QQ-ENGINE.md) 使用当前用户、同一 Windows 会话的签名 QQNT 进程唯一占用的候选库。仅 Codex 开发模式额外接受 localhost:5180。内置 Python 3.15.3 已验证 CLI 和活动库匹配，未证明在线登录和消息读取。 |
| 待处理 | 验收 QQ 换号、多个候选、会话与历史消息。另需 [干净系统安装、升级和卸载验证](WINDOWS-DISTRIBUTION.md)。 |
| 发行候选 | 产品版本一致性由 [版本检查](../installer/Test-ReleaseVersion.ps1) 自动校验。签名的 Windows 安装包须通过 [生命周期验收](../installer/WINDOWS-RELEASE-ACCEPTANCE.md) 后发布。 |
| 已放弃 | 正式版强制云端、Windows 10 兼容层、逐轮交接文档。保留历史部署和旧数据兼容。见 [决策](DECISIONS.md)。 |

## 8. 关键决策与维护

| 记录日期 | 生效决定 | 原因与已替代方案 |
| --- | --- | --- |
| 2026-12-01 | 有效 · [本机 API + PGlite](LOCAL-FIRST.md) | 无需登录与外部数据库，取代纯浏览器持久化和强制云部署。 |
| 2026-12-07 至 08 | 有效 · [独立平台适配](QQ-ENGINE.md) | 共用运行时并隔离数据，取代混合目录和额外机器人运行时。 |
| 2026-12-15 | 有效 · [Windows 11 25H2 x64 起](../installer/Relation.iss) | 统一最低版本，停止维护旧系统兼容层。 |
| 2026-12-16 | 有效 · [规则与事实分离](DECISIONS.md) | 按需定位，替代不断追加的交接记录。 |

更新触发条件见根目录 AGENTS.md。维护相应行的依据、日期与状态，旧决定标为已被替代。避免写入临时排查、私人关系、账号、密钥、聊天原文或逐轮工作日志。
