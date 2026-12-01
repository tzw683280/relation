# DATA-MODEL.md — 数据模型、存储与生命周期

> **2026-12-01 状态说明**：本文描述阶段 0 的浏览器本机库（Dexie / IndexedDB + RABK 备份）设计。
> 正式发行版的数据持久化已迁移到本机 API 的嵌入式 PostgreSQL（PGlite，迁移文件在 `api/migrations/`），
> 加密备份为 RCBK v1；浏览器侧 Dexie 代码仅保留用于读取旧本机数据并迁移。
> 下文实体语义仍可作为参考，但存储实现与备份格式以当前代码为准。
>
> 配套：`ARCHITECTURE.md`（技术栈）、`SECURITY.md`（密码学细节）、`IMPORT-SPEC.md`（解析细节）、`AI-PIPELINE.md`（证据与记忆语义）
> 所有实体定义以本文为准；其他文档只引用，不重复定义。

---

## 1. 约定

### 1.1 加密信封

所有敏感字段统一使用记录级加密信封：

```ts
type Cipher = {
  ev: 1                 // envelope version，加密格式版本
  kv: number            // key version，用于密钥轮换
  iv: Uint8Array        // 12 字节随机 IV（每条记录独立）
  ct: ArrayBuffer       // AES-256-GCM 密文（含 16 字节认证标签）
}
```

- AAD（附加认证数据）由程序计算，不落库：
  `utf8(`${store}|${primaryKey}|${tenant}|${ev}|${kv}`)`
  `tenant` 为 `contactId` 或 `personaId` 或 `global`。
- 密文跨记录、跨联系人搬移会导致解密失败，从而阻止"粘贴他人密文"类攻击与程序 Bug 造成的数据串位。
- 明文只存在于内存中的领域对象；仓储层返回已解密对象，写入时加密。UI 不接触 `Cipher`。

### 1.2 字段分类

| 分类 | 处理 | 示例 |
| --- | --- | --- |
| 敏感内容 | **必须加密** | 消息正文、引用、原始字段、姓名、别名、备注、报告正文、档案、记忆、对话内容 |
| 索引元数据 | 明文 | 主键、`contactId`、`conversationId`、时间戳、时间精度、类型、方向、状态、计数、版本 |
| 不可逆派生值 | 明文（带密钥的 HMAC） | 内容哈希、发送者标识哈希 |
| 配置 | 分类处理 | 供应商 ID、模型名、Base URL 明文；API Key 密文 |

**明文元数据可被推断的信息**（如实记录在 `PRIVACY.md`）：联系人数、会话数、消息量、活跃时间分布、消息类型占比、导入批次与文件大小、供应商与模型选择。这些足以推断"用户在什么时间段和某人聊得频繁"，属于本方案接受的残余风险；不额外加密计数类字段是性能与可用性的必要取舍。

### 1.3 溯源字段（所有用户数据实体共有）

```ts
type Provenance = {
  platform: 'wechat' | 'qq' | 'other'
  importId: string
  sourceFileName: string          // 加密存储于记录 enc 体内
  sourceMessageId?: string        // 原始导出文件中的消息 ID（若有）
  parserId: string                // 如 'wechat.json'
  parserVersion: string           // 如 '1.2.0'
  normalizerVersion: string       // 归一化规则版本
  importedAt: number
  userEdited: boolean             // 用户是否修正过该记录
  editedAt?: number
  editNote?: string               // 加密
}
```

### 1.4 数据库

- 库名：`relation-ai`；Dexie 管理；`schemaVersion` 独立于加密信封 `ev` 与密钥版本 `kv`。
- 表数量：20 个（见 2.2），只增不轻易改主键。
- 事务原则：单事务 ≤ 500 条记录或 ≤ 8 MB 估算体积；大操作拆批 + 检查点。

---

## 2. 实体定义

### 2.1 实体关系

```mermaid
erDiagram
  CONTACT ||--o{ CONVERSATION : has
  CONTACT ||--o{ PARTICIPANT : maps
  CONVERSATION ||--o{ PARTICIPANT : includes
  CONVERSATION ||--o{ MESSAGE : contains
  CONTACT ||--o{ IMPORT_JOB : owns
  IMPORT_JOB ||--o{ MESSAGE : produced
  CONTACT ||--o{ ANALYSIS_REPORT : has
  ANALYSIS_REPORT ||--o{ CLAIM : contains
  CLAIM ||--o{ EVIDENCE : cites
  CONTACT ||--o{ PERSONA : has
  PERSONA ||--o{ PERSONA_MEMORY : owns
  CONTACT ||--o{ ADVISOR_SESSION : has
  ADVISOR_SESSION ||--o{ ADVISOR_MESSAGE : contains
  PERSONA ||--o{ SIMULATION_SESSION : runs
  SIMULATION_SESSION ||--o{ SIMULATION_MESSAGE : contains
  CONTACT ||--o{ PROVIDER_CONFIG : "feature routing (global)"
  CONTACT ||--o{ DELETE_JOB : "cleanup"
```

### 2.2 存储清单

| Dexie store | 主键 | 索引（明文） | 加密内容 |
| --- | --- | --- | --- |
| `contacts` | `id` | `platform`, `updatedAt`, `status` | 姓名、别名、备注、关系标签 |
| `conversations` | `id` | `contactId`, `[contactId+lastMessageAt]`, `isGroup` | 标题、参与者展示名 |
| `participants` | `id` | `conversationId`, `contactId`, `senderKeyHash`, `[conversationId+isSelf]` | 显示名、别名、身份说明 |
| `messages` | `id` | `contactId`, `conversationId`, `[conversationId+timestamp]`, `[contactId+timestamp]`, `contentHash`, `type`, `importId` | 正文、引用、原始载荷、表情/文件描述 |
| `importJobs` | `id` | `contactId`, `status`, `createdAt` | 文件名、错误明细、告警详情 |
| `reports` | `id` | `contactId`, `[contactId+createdAt]`, `status`, `snapshotId` | 章节正文、断言文本、结论摘要 |
| `reportSnapshots` | `id` | `contactId`, `createdAt` | 无（存 range、messageIdsHash、statsVersion、计数） |
| `evidence` | `id` | `reportId`, `claimId`, `messageId` | 无（仅引用关系，引用原文按 messageId 实时读取） |
| `personas` | `id` | `contactId`, `mode`, `updatedAt` | 风格画像、特征档案、少样本 |
| `personaMemories` | `id` | `personaId`, `contactId`, `[personaId+status]`, `[personaId+type]`, `[personaId+provenance]`, `contentHash` | 记忆内容、证据摘录、冲突说明 |
| `advisorSessions` | `id` | `contactId`, `updatedAt`, `status` | 标题、范围说明 |
| `advisorMessages` | `id` | `sessionId`, `contactId`, `[sessionId+createdAt]` | 正文、引用说明 |
| `simulationSessions` | `id` | `personaId`, `contactId`, `updatedAt`, `status` | 标题、情境文本 |
| `simulationMessages` | `id` | `sessionId`, `contactId`, `[sessionId+createdAt]` | 正文、变体、记忆引用说明 |
| `providerConfigs` | `id` | `providerId`, `featureKey`, `enabled` | **API Key**（独立子密钥） |
| `contactKeys` | `id`（= contactId） | `kv` | 联系人子密钥密文（DEK 包裹），删除即加密擦除 |
| `vaultMeta` | `id`（单条） | — | 不存明文密码；存 KDF 参数、盐、包裹 DEK/API Key 子密钥/HMAC 子密钥、校验块 |
| `usageLogs` | `id` | `createdAt`, `feature`, `status` | 无（不含正文） |
| `jobs` | `id` | `type`, `status`, `contactId` | 迁移/删除/恢复/加密轮换的检查点与错误 |
| `settings` | `key` | — | 仅非敏感偏好；脱敏规则与自定义别名属敏感，另存加密项 |

> `evidence` 不存储引用原文，渲染时按 `messageId` 从本地消息解密取值，确保引用永远与原文一致（见 `AI-PIPELINE.md` 第 5 章）。
>
> **命名对照**（与需求清单对齐）：实体 `PersonaProfile` 对应表 `personas`；实体 `KeyVault` 对应表 `vaultMeta` + `contactKeys`；实体 `SimulationSession` 对应表 `simulationSessions`。文档中两者视为同一对象。

### 2.3 TypeScript 定义（核心节选）

```ts
type ContactStatus = 'active' | 'deleting' | 'deleted'

type Contact = {
  id: string
  platform: 'wechat' | 'qq' | 'other'
  status: ContactStatus
  createdAt: number
  updatedAt: number
  stats: { conversations: number; messages: number; firstAt: number | null; lastAt: number | null }
  enc: Cipher            // { displayName, aliases[], note, relationshipLabel }
}

type Conversation = {
  id: string
  contactId: string
  platform: Contact['platform']
  isGroup: boolean
  participantCount: number
  messageCount: number
  firstMessageAt: number | null
  lastMessageAt: number | null
  importIds: string[]
  enc: Cipher            // { title, participantDisplayNames[] }
}

type Participant = {
  id: string
  conversationId: string
  contactId: string | null      // 本人或已知联系人时关联；群内他人在 v1 可为 null
  senderKeyHash: string         // HMAC(原始发送者标识)
  isSelf: boolean
  joinedAt?: number | null
  leftAt?: number | null
  enc: Cipher                   // { displayName, aliases[], note }
}

type MessageType = 'text' | 'image' | 'voice' | 'video' | 'file' | 'sticker'
  | 'link' | 'location' | 'redpacket' | 'recall' | 'system' | 'other'

type TimeConfidence = 'exact_ms' | 'exact_s' | 'exact_minute' | 'exact_day' | 'inferred' | 'missing'

type Message = {
  id: string
  contactId: string
  conversationId: string
  senderKeyHash: string
  isSelf: boolean
  timestamp: number | null      // 缺失为 null，绝不伪造
  timeConfidence: TimeConfidence
  type: MessageType
  contentHash: string           // HMAC-SHA-256（密钥来自 Vault）
  flags: string[]               // 'time_missing' | 'out_of_order' | 'empty_content' | ...
  dedup: {
    status: 'unique' | 'suspected' | 'confirmed' | 'restored'
    duplicateOf?: string
    reason?: 'source_id' | 'composite' | 'manual' | 'incremental_overlap'
  }
  provenance: Provenance
  enc: Cipher                   // { text, quote?, raw?, mediaLabel? }
}

type ImportJob = {
  id: string
  contactId: string
  status: 'pending' | 'detecting' | 'parsing' | 'preview' | 'importing' | 'done' | 'failed' | 'cancelled' | 'partial'
  platform: Contact['platform'] | 'unknown'
  format: string                // 'json' | 'jsonl' | 'html' | 'txt' | 'csv' | 'md' | 'unknown'
  bytes: number
  progress: { parsed: number; written: number; totalEstimate: number | null }
  counts: { inserted: number; suspectedDup: number; confirmedDup: number; skipped: number; failed: number }
  parser: { id: string; version: string }
  startedAt: number
  finishedAt?: number
  enc: Cipher                   // { fileName, warnings[], errors[], encoding, detectionNotes }
}

type AnalysisReport = {
  id: string
  contactId: string
  conversationIds: string[]
  range: { start: number; end: number }
  snapshotId: string
  status: 'generating' | 'ready' | 'failed'
  model: { providerId: string; modelName: string; featureKey: 'analysis' }
  statsVersion: string
  enc: Cipher                   // { sections[], claims[], scores[], warnings[], summary }
}

type ClaimType = 'fact' | 'inference' | 'uncertain'

type Claim = {
  id: string
  reportId: string
  type: ClaimType
  stance: 'supports' | 'refutes' | 'context' | 'none'
  confidence: 'low' | 'medium' | 'high'   // 标签而非概率
  insufficientEvidence: boolean
  evidenceIds: string[]
  enc: Cipher                   // { text, basis, uncertaintyNote }
}

type Evidence = {
  id: string
  reportId: string
  claimId: string
  messageId: string
  stance: 'supports' | 'refutes' | 'context'
  origin: 'model_cited' | 'user_added'
  createdAt: number
}

type Persona = {
  id: string
  contactId: string
  mode: 'style' | 'deep'
  version: number
  updatedAt: number
  enc: Cipher                   // { styleProfile, traitProfile, sampleMessageIds[], disclaimerAcceptedAt }
}

type MemoryType = 'baseInfo' | 'interest' | 'event' | 'sharedExperience' | 'opinion' | 'habit' | 'simulation'
type MemoryProvenance = 'fact' | 'extracted' | 'inferred' | 'simulated'

type PersonaMemory = {
  id: string
  personaId: string
  contactId: string
  type: MemoryType
  provenance: MemoryProvenance
  status: 'active' | 'superseded' | 'deleted'
  confidence: 'low' | 'medium' | 'high'
  contentHash: string
  evidenceIds: string[]
  supersededBy?: string
  pinned: boolean
  createdAt: number
  updatedAt: number
  enc: Cipher                   // { content, evidenceQuotes?, conflictNote?, sourceSessionId? }
}

type ProviderConfig = {
  id: string
  providerId: 'deepseek' | 'zhipu' | 'moonshot' | 'dashscope'
  featureKey: 'analysis' | 'advisor' | 'persona' | 'default'
  modelName: string
  baseUrl: string
  enabled: boolean
  isDefault: boolean
  lastTest: { at: number; ok: boolean; latencyMs?: number; errorCode?: string; capabilityHash?: string } | null
  enc: Cipher                   // { apiKey }
}

type UsageLog = {
  id: string
  providerId: string
  modelName: string
  feature: 'analysis' | 'advisor' | 'persona'
  requestId: string
  promptTokensEst: number
  completionTokensEst: number
  latencyMs: number
  status: 'ok' | 'error' | 'aborted'
  errorCode?: string
  createdAt: number
  // 明确禁止：正文、摘要、联系人姓名、密钥任何片段
}
```

---

## 3. 加密范围与性能

### 3.1 加密字段是否影响查询

| 操作 | 依赖 | 是否需要解密 |
| --- | --- | --- |
| 联系人列表（名称搜索） | 姓名加密 | 需要解锁后解密（联系人数少，可全量缓存） |
| 会话内按时间翻页 | `[conversationId+timestamp]` | 仅解密当前页 |
| 全文搜索 | 正文加密 | 需解密目标范围；按会话/联系人逐级扩大，带进度 |
| 去重 | HMAC 内容哈希 | 不需要解密 |
| 统计（消息量/时段/类型） | 明文元数据 | 不需要解密正文 |
| 报告证据定位 | `messageId` | 解密该条 |

### 3.2 性能策略（阈值待实测）

1. Worker 内完成批量加解密；主线程只接收解密后的分页数据。
2. 解密缓存：按会话 LRU（默认 500 条），锁定时立即清空。
3. 统计全部走明文元数据 + 已解密缓存，避免反复解密。
4. 全文搜索先搜当前会话；扩大到联系人时显示进度与条数上限，超过上限提示缩小范围（阈值阶段 2 实测后写入 `TESTING.md` 基线）。
5. 密文以 `ArrayBuffer` 存储，不使用 Base64（体积约 1.33 倍、额外 CPU）。

---

## 4. 消息去重与冲突

### 4.1 依据优先级

1. **来源标识**：同平台 + 同会话 + 同 `sourceMessageId`（非空且可信）→ 判为**确认重复**。
2. **复合键**：同平台 + 同会话 + `senderKeyHash` + 原始时间（在相同 `timeConfidence` 精度下归一）+ `contentHash` + 相邻消息上下文哈希（前一条/后一条）→ 判为**确认重复**。
3. **弱匹配**：上述字段相同但缺少 `sourceMessageId`、且时间精度较低（`exact_minute`/`exact_day`/`inferred`）→ 判为**疑似重复**，不自动删除，进入预览由用户选择。
4. **仅内容相同**：同发送者内容相同但时间不同 → **不重复**（真实重复发言很常见）。
5. **跨文件 / 跨批次**：允许确认重复（同一会话的多次导出），记录 `provenance.importId` 保留首条，重复计数写入新批次。

### 4.2 状态与恢复

- `unique`：正常。
- `suspected`：保留在库中，默认参与展示，UI 标"疑似重复"。
- `confirmed`：默认不参与分析与展示；保留实体（软去重），可一键"恢复"（改 `restored`）。
- `restored`：用户已确认保留，后续导入不再自动并入。
- 任何自动判定都可撤销；撤销写 `dedup.reason = 'manual'`，并加密记录操作时间与来源批次。

### 4.3 增量导入

- 导入前按"会话 + 时间重叠区间"估算重叠；重叠区走上述判定。
- 结果分为新增 / 确认重复 / 疑似重复 / 冲突（同 `sourceMessageId` 但内容不同）四类。
- 冲突**不覆盖**旧数据，生成告警并保留两份，由用户在预览中裁决；裁决记录写入 `ImportJob.enc`。

---

## 5. 群聊与身份映射

### 5.1 建模

- `Participant` 是会话内的身份单元；`senderKeyHash` 为原始标识（wxid/QQ 号/昵称占位）的 HMAC，避免明文 ID 落库。
- `displayName` 与 `aliases` 加密；成员改名通过新增别名 + `joinedAt/leftAt` 表达，不覆盖历史。
- 群成员变化：同一 `senderKeyHash` 的离开/再加入通过多条 `Participant` 区间记录表达，分析按区间归属。

### 5.2 分析边界

- v1 群聊支持：导入、基础统计、按"本人 + 指定成员"的二人视角分析。
- 未指定成员的群聊：仅基础统计，不生成关系报告。
- 报告必须记录 `conversationIds` 与成员范围，证据校验限定在该范围内（见 `AI-PIPELINE.md`）。
- 单聊与群聊数据严格按 `contactId + conversationId` 隔离；群内其他成员不创建独立 `Contact`，避免"一个人被误当成多个联系人"。

---

## 6. 数据删除

### 6.1 分级

| 级别 | 触发 | 行为 |
| --- | --- | --- |
| 批次删除 | 导入批次 | 删除该批次产生的消息；若消息被报告的 `snapshot` 引用，报告标记"证据缺失" |
| 联系人删除 | 联系人卡片 | 加密擦除 + 全量关联清除 + 完整性校验 |
| 单条记忆/会话删除 | 档案/会话页 | 软删除（tombstone）可撤销；"彻底删除"才物理清除 |
| 全量清空 | 隐私页 | 删除数据库 + 清除 Vault 元数据 + 重新初始化 |

### 6.2 联系人删除流程（不依赖单个大事务）

1. 校验密码与二次确认，展示影响面（消息数、报告数、档案数）。
2. `contacts.status = 'deleting'`，创建 `jobs` 记录（`type='contact_delete'`）。
3. **加密擦除**：立即删除 `contactKeys[contactId]` → 剩余密文不可解密（即使清理中断）。
4. 分批删除（每批 200 条，按索引游标推进）：messages → participants → conversations → reports → evidence → snapshots → personas → personaMemories → advisor* → simulation* → importJobs。
5. 每批更新检查点；页面刷新后可续跑；失败重试 3 次后暂停并提示。
6. 完成后跑完整性检查：无残留 `contactId` 引用；计数为 0；抽样解密应失败。
7. 写入审计记录（本地，不含内容）：删除时间、范围、结果。

### 6.3 孤儿数据审计

- 手动入口 + 阶段 2 自动化测试：扫描各表 `contactId` 是否存在于 `contacts`；创建时间倒序抽样解码验证。
- 发现孤儿仅报告，不自动删除；由用户确认清理。

---

## 7. 数据库迁移

### 7.1 两类迁移

| 类型 | 机制 | 限制 |
| --- | --- | --- |
| 结构迁移（增表/索引/字段） | Dexie `version(n).stores(...)` | 发生在版本升级事务内，**必须秒级完成** |
| 数据迁移（重算哈希、补字段、重加密） | `jobs` 中的可恢复后台任务 | 升级事务内不做大数据遍历 |

### 7.2 流程

1. 启动读取 `vaultMeta.schemaVersion` 与 Dexie 当前版本。
2. `appVersion` 高于数据库版本 → 提示"建议先导出加密备份"（用户可跳过，风险自担）。
3. Dexie 打开并执行结构迁移；失败 → 只读模式 + 导出入口 + 错误码。
4. 依次执行待办数据迁移任务（带进度、可取消、可续跑）；期间相关功能显示"数据升级中"。
5. 全部完成后写入新 `schemaVersion` 与迁移记录。

### 7.3 高风险迁移（如加密格式升级）

不使用就地转换：

1. 提示并生成加密备份（或自动导出到临时库）。
2. 新建影子库 `relation-ai-shadow-<v>`，按新格式写入并校验（计数、抽样解密、引用完整性）。
3. 校验通过后切换 `settings.activeDb`，旧库保留 7 天或用户手动清理。
4. 切换失败 → 回退指针，旧库仍可用。

### 7.4 版本兼容

- 应用版本低于数据库版本：进入**只读 + 导出模式**，禁止写入（防止新字段丢失）。
- 备份文件含 `schemaVersion` 与 `appVersion`；恢复时按迁移链逐级升级。
- 不支持"降级数据库"；降级只能通过备份恢复到旧版本应用。

---

## 8. 备份与恢复

### 8.1 范围

- 全量备份 / 单联系人备份。
- 内容：联系人、会话、参与者、消息、导入批次、报告与证据、档案与记忆、顾问与模拟记录、设置中的敏感项。
- **不包含**：API Key（安全考虑，恢复后需重填）；用量日志（可选包含，不含正文）。

### 8.2 格式 `RABK` v1

```text
[未加密头]
magic "RABK" | formatVersion=1 | schemaVersion | appVersion
kdf: { id: "PBKDF2-SHA256", iterations, salt }
chunkCount | createdAt | scope(contactIds 的 HMAC)
[加密段]
manifest: { entityCounts, chunkHashes[], totalBytes, sourceDbId }
chunks: 每条 256 条记录为一个 chunk，独立 IV 的 AES-GCM
```

- 备份密码独立于解锁密码（可相同，但使用独立盐派生 `backupKey`）。
- 完整性：每个 chunk 密文的 SHA-256 写入 manifest；manifest 本身加密并认证。
- 恢复前必须通过：魔数/版本、密钥校验、chunk 哈希、结构校验。
- **密码遗忘即无法恢复**：不设后门、不做密钥托管；UI 明示。

### 8.3 恢复流程（防失败损坏现有数据）

1. 选择备份 → 输入密码 → 校验头与 manifest。
2. 预览：实体数量、时间范围、涉及联系人、与现有数据的冲突预估。
3. 恢复到影子库 `relation-ai-restore-<ts>`，逐 chunk 解密写入，记录进度与失败位置。
4. 校验：计数一致、抽样解密、引用完整性（消息→会话、证据→消息、记忆→档案）。
5. 用户选择合并策略：`merge`（按身份键去重合并）或 `replace_contact`（替换指定联系人）。
6. 分批写入正式库，批次标记 `restoreBatchId`；失败可整体回滚（删除该批次写入的记录）。
7. 删除影子库；写审计记录。

### 8.4 手动完整性检查

- 入口：隐私页。检查项：表计数、引用完整性、抽样解密、Vault 元数据一致性、孤儿数据。
- 结果分级：通过 / 警告（可修复项）/ 失败（建议立即备份并联系支持）。
- 不自动"修复"数据；修复动作需用户确认。

---

## 9. 索引与容量

- 预估：单联系人 10 万条消息；首版支持总量 50 万条（超出提示归档或分库，分库不在 v1）。
- 空间：密文与明文体积近似（AES-GCM 仅增加 16 字节标签 + IV + 头），索引元数据额外占位。
- 配额：导入前 `navigator.storage.estimate()`；剩余空间不足 1.5 倍预估体积时阻断并提示。
- 持久化：首次导入时请求 `navigator.storage.persist()`，结果如实展示。

---

## 10. 一致性检查清单（文档与实现对照）

- [ ] 所有敏感字段均放入 `enc`，无遗漏（阶段 2 用 Zod Schema + 字段清单测试）
- [ ] 任何仓储查询都必须带 `contactId` 或显式全量导出标记
- [ ] 解密必须使用 `contactKeys` 中的对应子密钥，不存在跨联系人回退路径
- [ ] 模拟消息永不写入 `messages`
- [ ] `generated/simulated` 记忆永不升级为 `fact`
- [ ] 删除后残留计数为 0、抽样解密失败
- [ ] 备份恢复后可被同一应用完整读取，且密钥不在备份中
