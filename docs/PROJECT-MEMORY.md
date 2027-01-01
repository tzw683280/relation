# Relation 项目记忆

当前事实基准为 2026-12-23 工作区源码。查找规则见 [AGENTS.md](../AGENTS.md)，设计理由见 [DECISIONS.md](DECISIONS.md)。源码支持、实测结果和已发布安装包是三种不同状态。

## 1. 产品定位

面向希望理解日常互动、维护朋友、家庭、工作或亲密关系的 Windows 用户。用户授权导入本机聊天，查看可追溯的关系分析、人物画像和变化，结合沟通顾问与待办行动。正式版无需官方账号、服务器或域名。离线可管理本机数据，模型调用需网络与用户自备密钥。跨设备靠加密备份恢复，不做默认云同步。保留旧部署与迁移兼容，放弃强制云端、重复登录和独立机器人服务。

## 2. 当前技术架构

- [React / TypeScript / Vite](../web/package.json) 负责界面和分析编排。[开发脚本](../web/scripts/dev-codex.mjs) 在 web/ 运行 npm run dev:codex，前端 localhost:5180，API 127.0.0.1:47654，Bridge 127.0.0.1:47653。先复用可用环境，脚本要求前端、API 端口空闲，检查 Bridge 的 apiOrigin。普通 Vite 预览不具备完整本机授权。
- [Launcher](../launcher/LauncherPaths.cs) 使用 .NET 10 WinForms 与 WebView2，正式版由 [Hono](../api/src/app.ts) 提供 React 生产资源。[本机连接层](../api/src/db/local.ts) 使用 PGlite，版本演进见 [SQL 迁移](../api/migrations/)。云端 PostgreSQL 是旧部署选项。正式数据默认位于 %LOCALAPPDATA%/Relation/data，开发默认 dev-data，实际以 RELATION_DATA_DIR 为准。
- [Node Bridge](../local-engine/bridge.mjs) 调度 Python 子进程，微信走 [engine_cli.py](../local-engine/engine_cli.py) 和 wx4，QQ 走 [独立读取适配器](../local-engine/connectors/qq_reader.py)。两者复用运行环境。安装和 ABI 见 [Windows 分发](WINDOWS-DISTRIBUTION.md)。源码变更不会更新已安装程序。
- 排障时区分 API /health 的 db、Bridge /health 的 apiOrigin、配对与会话授权及实际业务请求。WebView2 导航完成后仍需确认 React 挂载。日志位于 %LOCALAPPDATA%/Relation/Launcher/logs。授权失败不直接归因于代理或 wx4。

- [任务中心](../web/src/features/tasks/tasks.ts) 管理当前窗口内的导入、聊天记录导出、关系报告导出、关系分析、档案阶段和报告整合。切换路由不取消，完全退出后不后台调用模型。近期记录仅在内存，分析会话与微信导入断点复用原有持久化。脱敏诊断保存在对应前端来源的 localStorage，键为 `relation.task.diagnostics.v1`，写入时只保留近 7 天最多 150 条。开发环境修改 Bridge 须在下次正常启动后生效。实机导入、模型和本机文件夹导出保存仍需人工验收。

## 3. 核心业务

| 业务 | 规则与代码入口 |
| --- | --- |
| 平台与联系人 | [账号视图](../web/src/features/contacts/AccountOutlet.tsx) 与 [API 过滤](../api/src/lib/platform.ts) 共同约束工作台、联系人、待办与历史报告。按当前用户、平台和活动账号查询，微信旧资料需确认归属，文件与未绑定资料独立查看。未核实账号时只允许显式选择离线档案，不能用历史目录猜测。两平台支持刷新会话换号、断开和重新连接，见 [导入规范](IMPORT-SPEC.md)。已做合成换号测试，实际客户端需手验。源端删除的联系人保留本机档案并标记不可再提取。头像缺失用中性占位，按 [头像模块](../api/src/features/contacts/avatars.ts) 补全。 |
| 导入 | [微信任务](../web/src/features/import/import-runner.ts) 和 [QQ 导入](../web/src/features/import/QqImportPanel.tsx) 选择会话和范围，预览后写入本机。QQ 全时间增量按当前数据库时间和 ID 摘要核对可读前缀，不再信任浏览器历史游标。微信按实际分库编号关联消息和媒体，丢失副本标记不完整。新记录按 `wx:<账号>:<会话>` 隔离，旧记录在详情确认归属后保留原键。按 [资料同步](../api/src/features/contacts/sync.ts) 更新已有联系人。独立 [导出页](../web/src/pages/ExportPage.tsx) 分「聊天记录」和「关系报告」两个页签。聊天记录只导出已保存消息；关系报告复用已保存报告、档案阶段和人物风格，导出 HTML 或 PDF，不重新调用模型。点击导出后由 [本机 API](../api/src/features/exports/save.ts) 打开 Windows 文件夹选择窗口，网页只提交本次选择产生的授权和文件名，本机服务写入完整文件。开发浏览器和安装版都走同一本机服务，不使用浏览器文件写入授权。成功后可打开文件或所在文件夹。回导、快照、兼容限制见 [导入规范](IMPORT-SPEC.md)。 |
| 刷新与缓存 | 导入页主动检测微信/QQ 会话，联系人页按平台同步已导入资料，联系人详情只刷新当前联系人；工作台、长期记忆、扫描记录与数据统计重新请求页面数据。刷新由生成序号丢弃过期响应、不调用模型、不清空现有数据、不做后台轮询。头像按内容、版本或资料更新时间失效，来源空值不覆盖有效头像。 |
| 基线与增量 | [联系人分析](../web/src/features/analysis/ContactReportDialog.tsx) 调用 [覆盖查询](../api/src/features/analysis/routes.ts)，按配置、时间范围、消息 ID 和失效记录找待处理消息。无新增直接返回。analysis_sessions 游标用于续读，analyzed_message_ids 和已完成任务等用于判断覆盖，不能只看时间。有意全量重新分析保留原语义。 |
| 报告与证据 | [执行器](../web/src/features/analysis/engine.ts) 保存阶段记忆、草稿和分析状态。[报告接口](../api/src/features/reports/routes.ts) 按任务关联报告。分析按 analysis-v4 阅读完整语境，分段记忆保留关系背景、互动状态、事件因果和代表原话。引用能回查时绑定原文，无法定位时保留综合判断，不伪造引用。关系雷达由模型评估互动活跃度、情感亲近度、双向投入度、沟通顺畅度、信任与开放度、关系稳定性。旧报告中被证据门槛隐藏的内容由 [本地恢复](../web/src/features/analysis/report-restore.ts) 重新展示，不重新调用模型。联系人聊天记录默认最新消息，支持向上分页、搜索和日期定位。 |
| 顾问 | [对话](../web/src/features/advisor/AdvisorWorkbench.tsx) 关联历史或上传报告，融合人物背景，保留用户目标与反馈。按用户、联系人和工作区版本隔离。历史对话共享本联系人记忆，保存重试使用已返回结果。 |
| 待办 | [扫描面板](../web/src/features/todos/ScanPanel.tsx) 由用户选择对象和范围，AI 建议进入候选，依据校验后由用户确认、修改或忽略。候选不能自动等同正式待办。 |

## 4. 安全与隐私

[本地架构](LOCAL-FIRST.md) 与 [安全规范](SECURITY.md) 为入口。安装目录和用户数据分离。PGlite 目录不等于整库磁盘加密。敏感字段由 [data-crypto](../api/src/lib/data-crypto.ts) 做列级加密；本机 API 启动并开始监听后，[自动迁移](../api/src/lib/field-encryption-migrate.ts) 经 [DPAPI 二进制管道](../api/src/lib/dpapi.ts) 写入并回读校验快照，避免 Base64 输出触发 ENOBUFS。仅转换剩余明文，逐条核对写入结果，按批提交或回滚。大快照还原和失败保护见 [迁移测试](../api/src/lib/field-encryption-migrate.test.ts)。Bridge 经 [凭据适配](../local-engine/credential_store.py) 使用 Windows Credential Manager，API Key、配对凭据不进入备份或日志。正式 API 使用启动令牌，Bridge 校验回环来源和对应授权。保持账号、联系人和证据归属，聊天资料仅在用户授权的指定功能中发给选定模型。

可携带 RCBK 备份与当前 Windows 用户的 DPAPI 回退快照用途不同。[恢复接口](../api/src/features/backup/routes.ts) 先创建快照，失败则停止；已纳入 `analysis_call_usage`、`analysis_results`（导出解密/恢复重加密）、`analysis_units`、`analysis_changes`，恢复时将 `pending` 用量转为 `unknown`，并基于当前事务视图校验父记录归属。恢复加密 JSONB 列经 `encryptJsonForRecordSet` 解开一层后再交 `jsonb_populate_recordset`，修复双重 JSON 编码导致 `decryptJson` 失效的问题。媒体写入在 [媒体存储](../api/src/lib/media-store.ts) 强校验 SHA-256，备份恢复在数据库提交后再落盘。`qq-assets` 旧兼容跳转已要求登录，头像令牌禁止 `..`。离线 HTML 导出模板 [offline-html.ts](../web/src/features/export/offline-html.ts) 自身负责标题转义、nonce 与 `data:image/` 校验。关系报告 HTML [report-html.ts](../web/src/features/export/report-html.ts) 同样只内嵌 `data:image/` 头像，脚本使用 nonce，不引用外部资源。PDF 由 [report-pdf.ts](../web/src/features/export/report-pdf.ts) 嵌入 `web/public/fonts/NotoSansSC-Regular.otf` 绘制正文。`wechat_cache.py` 的 `purge_all` 一并清理 `.pending-delete-*` 残留目录。同 ID 合并可能覆盖既有值，迁移与删除前核对归属、明确授权并保留回退路径。禁止用重建用户库排障。

## 5. AI 与成本

[供应商适配](../web/src/features/analysis/provider.ts) 复用 DeepSeek、智谱 GLM、Kimi、阿里云百炼。报告与顾问分开选模型，切换不搬用不兼容任务的记忆。保持用户选择和 [预算策略](../web/src/features/analysis/model-params.ts)。分析重点随任务保存，改变重点或配置需重新核对匹配范围。

短输入可直接生成，长输入分批阅读再综合，超限分层合并。使用 [历史上下文](../web/src/features/analysis/contact-history.ts) 和 [请求指纹](../web/src/features/analysis/reuse.ts)，不靠模型判断重复。完整输入和证据优先。未知计费不能当作零，已存草稿优先恢复保存。顾问正常对话复用一次响应提取记忆。统计边界与修复规则见 [分析流程](AI-PIPELINE.md)。

## 6. UI 与品牌

温暖、专业、简洁，面向多种关系。[样式入口](../web/src/index.css) 统一使用温暖浅色。正文、聊天列表和报告采用暖白哑光实体表面，并叠约 3% 颗粒。画布使用低饱和灰蓝、暖杏和雾绿弥散底光，由 [AmbientMesh](../web/src/components/layout/AmbientMesh.tsx) 缓慢漂移；减少动效时静止。页面不可见或窗口最小化时暂停底光动画，页面脚本、分析和任务继续运行。液态玻璃用于顶栏、侧边栏、底部导航、Tab 胶囊、顾问输入条和浮层，带 1px 受光边与轻量大阴影。顶栏随页面一起滚动，避免长页面被置顶玻璃遮挡；侧边栏与底部导航仍保持悬浮。仅选中指示器使用 [SVG 位移镜片](../web/src/components/ui/LiquidIndicator.tsx)。下拉选项、模型选择、选项芯片、选项卡片和会话勾选行复用同一套玻璃材质。侧栏与底部导航、Tab、分段选项、模型下拉及其它选项组在鼠标悬停或键盘焦点时由液态指示器预览目标，点击后才切换选中或进入页面，见 [Select](../web/src/components/ui/Input.tsx)、[OptionGroup](../web/src/components/ui/OptionGroup.tsx)、[ChoiceChip](../web/src/components/ui/ChoiceChip.tsx) 与 `.option-card` / `.session-row`。交互动效为 100–300ms 缓出，按下约 0.97，不做回弹。玻璃透明度固定为完整效果，设置中不再提供减少透明度开关或透明度调节。系统减少透明度、高对比度和减少动效优先。WebView2 视觉和缩放效果需实机验收。微信和 QQ 各自管理，共享界面规范。关系档案保留概览、人物风格、阶段与报告、现实反馈四个栏目。画像、雷达和时间线按真实数据展示，保留已验收的探索和证据入口。减少重复提示和装饰操作，缺少数据时说明范围。

## 7. 状态与验收

| 状态 | 事实及下一步 |
| --- | --- |
| 已实现 | [本机 API](../api/src/index.ts)、[Launcher](../launcher/MainForm.cs)、[导入与导出](QQ-ENGINE.md)、[分析与恢复](AI-PIPELINE.md) 已有实现。 |
| 已验证 | 本次 [引擎测试](../web/src/features/analysis/engine.test.ts) 与 [参数测试](../web/src/features/analysis/model-params.test.ts) 共 49 项通过，使用模拟响应。此前隔离运行和 QQ 样本验证见专业文档，不能外推为所有系统已通过。 |
| 已实现但待用户验收 | 在真实客户端验收微信和 QQ 来源、会话隔离、证据、导出、报告、顾问及跨设备恢复。详见 [QQ 限制](QQ-ENGINE.md) 和 [备份](LOCAL-FIRST.md)。 |
| 开发中 | [分析用量](../api/src/features/analysis/calls.ts) 有已接入阶段的回执，尚无全部功能的可核实账单。 |
| QQ 本机连接 | [QQ 账号识别](QQ-ENGINE.md) 使用当前用户、同一 Windows 会话的签名 QQNT 进程唯一占用的候选库。仅 Codex 开发模式额外接受 localhost:5180。内置 Python 3.15.3 已验证 CLI 和活动库匹配，未证明在线登录和消息读取。 |
| 待处理 | 验收 QQ 换号、多个候选、会话与历史消息。另需 [干净系统安装、升级和卸载验证](WINDOWS-DISTRIBUTION.md)。 |
| 发行检查 | 产品版本一致性由 [版本检查](../installer/Test-ReleaseVersion.ps1) 自动校验。签名安装包的虚拟机生命周期仍以 [验收说明](../installer/WINDOWS-RELEASE-ACCEPTANCE.md) 为准。 |
| 自动检查 | 推送 main 和 PR 运行 [Web 质量检查](../.github/workflows/quality.yml) 和 [安装脚本检查](../.github/workflows/installer-validation.yml)。[端到端测试](../.github/workflows/e2e.yml) 仅手动触发，按需回归。 |
| 已发布安装包 | 2026-12-31 发布未签名 v0.1.5，版本标识与 main 一致，v0.1.4 标签保留。下载入口见仓库首页。干净 Windows 11 的安装、升级和卸载验收仍未完成。 |
| 已放弃 | 正式版强制云端、Windows 10 兼容层、逐轮交接文档。保留历史部署和旧数据兼容。见 [决策](DECISIONS.md)。 |

## 8. 关键决策与维护

| 记录日期 | 生效决定 | 原因与已替代方案 |
| --- | --- | --- |
| 2026-12-01 | 有效 · [本机 API + PGlite](LOCAL-FIRST.md) | 无需登录与外部数据库，取代纯浏览器持久化和强制云部署。 |
| 2026-12-07 至 08 | 有效 · [独立平台适配](QQ-ENGINE.md) | 共用运行时并隔离数据，取代混合目录和额外机器人运行时。 |
| 2026-12-15 | 有效 · [Windows 11 25H2 x64 起](../installer/Relation.iss) | 统一最低版本，停止维护旧系统兼容层。 |
| 2026-12-16 | 有效 · [规则与事实分离](DECISIONS.md) | 按需定位，替代不断追加的交接记录。 |

更新触发条件见根目录 AGENTS.md。维护相应行的依据、日期与状态，旧决定标为已被替代。避免写入临时排查、私人关系、账号、密钥、聊天原文或逐轮工作日志。
