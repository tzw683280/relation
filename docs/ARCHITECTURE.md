# ARCHITECTURE.md — 系统架构（阶段 0 修订版）

> **2026-12-01 状态说明**：本文是阶段 0 的历史设计，主体描述的是“纯本地、无自建后端”的早期方案。当前实现已调整为：
>
> - 正式发行版为本地优先：Launcher 同时启动本机 Hono API（嵌入式 PGlite 数据库）与 `local-engine`；
> - React 生产构建由本机 API 直接提供，只监听 `127.0.0.1`；
> - 云端模式（PostgreSQL + 账号体系）保留用于旧部署与历史数据迁移，不再是发行版必需；
> - 微信读取使用 `wx4`，按 GPL-3.0 分发；不再把自主引擎作为前置条件。
>
> 本地优先架构、数据目录、加密备份与迁移见 [LOCAL-FIRST.md](LOCAL-FIRST.md)。
>
> 下方 Dexie、IndexedDB、无后端、Browser Direct 等描述仅保留历史记录，不再作为当前实施依据。当前架构与 Windows 分发方案见 [README](../README.md) 和 [WINDOWS-DISTRIBUTION.md](WINDOWS-DISTRIBUTION.md)。

> 项目：AI 聊天关系分析与沟通辅助平台
> 版本：rev.2（阶段 0 架构审查后）
> 状态：**待产品负责人批准**；批准前不初始化项目、不安装依赖、不写业务代码
> 适用文档集见文末「文档索引」

---

## 0. 本轮修订摘要

| # | 原方案 | 修订后 | 原因 |
| --- | --- | --- | --- |
| 1 | JavaScript + JSDoc | **TypeScript（strict）** | 数据模型与 AI JSON 契约复杂，类型是正确性基础设施 |
| 2 | 直接操作 IndexedDB | **Dexie 统一封装** | 迁移、事务、索引管理需要成熟实现 |
| 3 | 手写校验 / 信任模型输出 | **Zod 覆盖全部外部边界** | 导入数据与 AI 输出均不可信 |
| 4 | 仅加密 API Key，聊天明文 | **字段级加密全量敏感数据 + 索引元数据白名单** | 消除"密钥加密、内容裸奔"的不一致 |
| 5 | 单一主密钥 | **KEK → DEK → 联系人子密钥三级密钥体系** | 支持改密码、密钥轮换、按联系人擦除 |
| 6 | FastAPI 承担健康检查与静态托管 | **v1 取消自建后端**，纯静态部署 | 没有业务职责的服务是纯维护成本 |
| 7 | 简单三元组去重 | **来源标识 + 精度 + 哈希 + 疑似/确认分级 + 可恢复** | 防止误删真实消息 |
| 8 | 单一联系人模型 | **Participant / 身份映射 / 群成员别名 / 时间边界** | 群聊是首版输入，必须建模 |
| 9 | 单事务级联删除 | **可恢复批处理删除 + 加密擦除 + 孤儿审计** | 大数据量下单个事务不可行 |
| 10 | "支持回滚" | **迁移状态机 + 影子库 + 升级前备份** | IndexedDB 版本升级不可逆，必须按真实机制设计 |
| 11 | UI 优先的阶段划分 | **基础设施优先的 9 阶段** | 数据/加密底座先于业务 |
| 12 | 证据仅有 messageIds | **Claim/Evidence 实体 + 数据快照 + stance + 本地取原文** | 防止模型伪造引用 |
| 13 | 未定义提示词注入防护 | **不可信数据定界 + 上下文白名单 + 输出校验 + 测试语料** | 聊天记录天然是外部输入 |
| 14 | 无备份体系 | **加密备份格式 RABK v1 + 影子恢复 + 完整性校验** | 本地优先必须防数据丢失 |

---

## 1. 产品定位与范围（不变）

用户导入微信 / QQ 聊天记录，本地完成解析、统计与加密存储；在用户明确授权下，把**选定片段**与 API Key 直接发送给用户自选的模型供应商（DeepSeek / 智谱 / Kimi / 百炼）；产出关系分析报告、沟通顾问对话与人物模拟。

三个业务模块保持逻辑独立、共享只读数据底座：

1. AI 关系分析（证据化报告）
2. AI 沟通辅助（顾问）
3. AI 人物模拟室（风格模拟 / 深度模拟 + 记忆系统）

**首版不做**：直接读取微信/QQ 数据库、云同步、账号体系、服务端代理、订阅计费、海外模型、微服务 / K8s / Redis / 消息队列 / 向量数据库 / LangChain / Mem0 等重型设施。

---

## 2. 技术栈（定稿）

### 2.1 清单

| 层 | 选型 | 用途 | 明确不用的替代 |
| --- | --- | --- | --- |
| 语言 | TypeScript 5.x（`strict`） | 全前端代码与共享类型 | 不用 JS+JSDoc（见 D1） |
| 框架 | React 18+ | UI | 不引入 Next.js（无 SSR 需求） |
| 构建 | Vite | 开发与生产构建 | — |
| 路由 | React Router（library 模式） | 9 个主页面 + 详情 | 不做文件路由框架 |
| 状态 | Zustand | UI 态、Vault 状态、当前联系人 | 不用 Redux |
| 样式 | Tailwind CSS + CSS 令牌 | 设计系统 | 不用组件库（AntD/MUI） |
| 图表 | ECharts（按需注册 + 路由懒加载） | 雷达/热力/趋势/关系图 | 不用 Recharts（表达力不足） |
| 本地库 | Dexie 4.x | IndexedDB 封装、索引、事务、迁移 | 不手写 IDB 封装 |
| 校验 | Zod 4.x | 导入、AI 输出、配置、备份、跨模块边界 | 不用 io-ts/yup |
| 加密 | Web Crypto API（原生） | AES-256-GCM / PBKDF2 / HKDF | v1 不引入 Argon2 WASM（见 D5） |
| 测试 | Vitest + Testing Library + Playwright + fake-indexeddb + MSW | 单测/组件/E2E/DB/网络 | — |
| 代码质量 | ESLint（flat config）+ typescript-eslint + Prettier | Lint/格式 | — |
| CI | GitHub Actions | 质量门禁 | 不引入 Jenkins 等 |
| 后端 | **无（v1）** | 静态托管 + 平台安全头 | 不用 FastAPI（见 D6） |
| 包管理 | npm（锁定 lockfile） | 依赖 | 不引入 monorepo 工具 |

**版本策略**：初始化时取各库当前稳定版并锁定 `package-lock.json`；升级走独立 PR，需通过全部门禁。不在文档中假设未经验证的版本号。

### 2.2 TypeScript 决策（D1）

- **采用**。数据模型包含十余个实体、多个判别联合（消息类型、provenance、claim 类型）、Zod Schema 与 UI 状态机；类型错误若留到运行时就是用户数据损坏。
- **成本**：新增 `tsconfig`、`tsc --noEmit` 门禁、类型维护；新项目迁移成本≈0。
- **规范**：`strict: true`、`noUncheckedIndexedAccess: true`；禁止 `any`（`unknown` + Zod 解析）；外部数据必须先过 Zod 再进入业务层；`type` 与 `interface` 用法统一；路径别名 `@/`。
- **与原始指令的差异**：原指令写的是 JavaScript。本修订建议改为 TypeScript，**需要产品负责人确认**（Q-D1）。

### 2.3 依赖引入标准

任何新依赖必须满足：① 有当前阶段明确用途；② 无同等成本的自研替代；③ 维护活跃（近 6 个月有提交/发版）；④ 许可证为 MIT/Apache-2.0/ISC 等宽松协议；⑤ 体积与引入成本可接受；⑥ 在 `DECISIONS.md` 登记。

当前**不引入**：表单库（React Hook Form）、状态机库（XState）、日期库（dayjs 由原生 `Intl` + 轻量工具覆盖）、i18n、向量检索库、LangChain 类编排框架。触发条件写入 DECISIONS 的复核点。

---

## 3. 系统架构

```mermaid
flowchart TB
  subgraph B["浏览器（本地优先，v1 全部业务在此）"]
    UI["页面层\n9 个主页面 + 404"]
    MOD["业务模块层\nimport · analysis · advisor · persona · models · privacy · backup"]
    CORE["核心基础层\nvault · db(Dexie) · validation(Zod) · errors · logging"]
    AI["AI 层\nModelGateway · ConsentGate · ContextPack · Evidence · MockProvider"]
    WK["Web Worker\n解析 / 加解密 / 统计 / 导入批处理"]
    DB[("IndexedDB\nrelation-ai（Dexie）\n密文 + 白名单索引元数据")]
    UI --> MOD --> CORE --> DB
    MOD --> AI
    MOD --> WK --> CORE
    AI -->|"HTTPS 直连（Browser Direct）"| P["模型供应商 API"]
    AI -.->|"未来可选，用户主动启动"| LC["Local Companion\n本机代理（v1 不实现）"]
  end
  subgraph H["静态托管"]
    S["静态资源 + 安全响应头\n（仅本项目自身资源）"]
  end
  UI -.->|"加载静态资源"| S
```

### 3.1 模块职责

| 模块 | 职责 | 禁止事项 |
| --- | --- | --- |
| `pages` | 路由级编排、展示、交互 | 不直接访问 Dexie、不发模型请求、不做加解密 |
| `features/import` | 探测、适配、归一化、质检、去重、预览、批次 | 不直接写库（经 repository） |
| `features/analysis` | 统计、上下文打包、报告生成、证据校验 | 不直接调用供应商 API |
| `features/advisor` | 会话管理、上下文绑定、策略生成 | 不跨联系人取数 |
| `features/persona` | 风格画像、特征档案、记忆、模拟编排 | 模拟内容不得写回消息事实 |
| `features/models` | 供应商适配、能力矩阵、路由、用量 | 不持有明文 Key 的持久化 |
| `features/privacy` | 删除、导出、备份恢复、完整性检查 | 不绕过 Vault 直接读密文 |
| `lib/vault` | 解锁/锁定/派生/轮换/擦除 | 不向上暴露明文密钥 |
| `lib/db` | Dexie schema、仓储、事务、迁移、级联 | 不包含业务判断 |
| `lib/ai` | Gateway、Transport、错误、Token 估算 | 不包含具体业务提示词 |
| `lib/parsers` | 平台×格式适配器、归一化、质检 | 不写 UI 文案 |
| `lib/workers` | 解析、加解密、统计的 Worker 入口 | 不直接操作 DOM |

### 3.2 依赖方向（单向）

```
pages → features → { lib, constants, store }
features 之间禁止互相 import；跨模块只经 lib/db 或公共类型
lib 之间：db 不依赖 ai；ai 不依赖 db；vault 被二者依赖
```

ESLint `import/no-restricted-paths`（或等价规则）在阶段 1 建立，防架构腐化。

---

## 4. 目录结构（TypeScript）

```
relation-ai/
├─ README.md
├─ .gitignore  .editorconfig  .nvmrc
├─ docs/                      # 本套文档（见索引）
│  └─ testdata/               # 阶段 3 起：经脱敏的解析样例
├─ web/
│  ├─ index.html
│  ├─ vite.config.ts
│  ├─ tsconfig.json  tsconfig.node.json
│  ├─ eslint.config.js
│  ├─ package.json  package-lock.json
│  ├─ .env.example            # 仅 VITE_DEMO_MODE 等非敏感开关
│  ├─ public/                 # 图标、静态说明
│  └─ src/
│     ├─ main.tsx  App.tsx
│     ├─ router/index.tsx
│     ├─ pages/               # 9 主页面 + ContactDetail + NotFound
│     ├─ components/
│     │  ├─ layout/  ui/  chat/  charts/  evidence/
│     ├─ features/
│     │  ├─ import/  analysis/  advisor/  persona/  models/  privacy/  backup/
│     ├─ lib/
│     │  ├─ vault/  db/  crypto/  parsers/  ai/  stats/  validation/
│     │  ├─ errors/  logging/  export/  workers/
│     ├─ store/
│     ├─ constants/           # 路由、供应商能力矩阵、错误码、文案
│     ├─ types/               # 跨模块类型（与 Zod Schema 同源）
│     └─ mock/
│  └─ tests/
│     ├─ unit/  component/  e2e/  fixtures/
├─ api/                       # v1 不实现（保留空目录，见 D6 / Local Companion）
```

**说明**：`api/` 保持空目录，仅作为未来 Local Companion 或其他本地服务的占位，v1 不写入任何代码，也不部署 Python 服务。

---

## 5. 关键运行时流程

### 5.1 导入

```
选择文件 → 内容嗅探（非扩展名）→ 平台适配器 + 格式适配器
→ 归一化（编码/时间/类型/参与者）→ 质检（flags）→ 去重（疑似/确认）
→ 预览（前 N 条 + 统计 + 告警 + 冲突）→ 用户确认
→ Worker 中批量加密 → Dexie 分批事务写入 → 批次完成 → 统计摘要
```

### 5.2 AI 调用

```
业务模块提出需求
→ ContextPack 构建（本地统计 + 代表性采样 + 脱敏 + Token 预算）
→ ConsentGate 生成预览并等待用户同意（记录 requestId / payloadHash）
→ ModelGateway 选择 Provider 与模型（能力矩阵校验）
→ Transport 直连供应商（超时/取消/重试规则）
→ Zod 校验结构化输出 → 证据校验（真实存在 / 属于快照 / 属于该联系人）
→ 落库（加密）→ 展示（标注 AI 生成 + 免责）
```

### 5.3 锁定与解锁

```
未初始化 → 设置解锁密码 → 生成 KEK/DEK → unlocked
unlocked → 空闲 10 分钟 / 手动 / 页面关闭 → locked（内存密钥失效、请求中止、明文缓存清空）
locked → 输入密码 → 校验块通过 → unlocked
```

详见 `SECURITY.md`。

---

## 6. 存储与加密总览

- 数据库：IndexedDB，Dexie 管理，库名 `relation-ai`，语义化 schema 版本。
- **所有含个人内容的字段加密**：消息正文/引用/原始载荷、联系人姓名与备注、会话标题与成员名、报告正文与断言、人物档案、人物记忆、顾问与模拟消息、备份中的同等内容。
- **仅保留白名单元数据明文**用于索引与列表：主键、`contactId`、`conversationId`、时间戳、时间精度、消息类型、方向、发送者标识哈希、内容 HMAC、导入批次、解析器版本、状态、计数。
- 加密粒度：**记录级字段加密**（不是整库单文件），AAD 绑定 `store|id|tenant|ev|kv`，防止密文跨记录/跨联系人搬移。
- 元数据泄露面、字段级加密的性能策略、密钥层级见 `DATA-MODEL.md` 第 3 章与 `SECURITY.md` 第 3 章。

---

## 7. AI 通信架构（摘要）

- **ModelGateway**：业务唯一入口；Provider 适配器封装差异；统一错误码。
- **能力矩阵**（非布尔）：结构化输出、流式、可取消、上下文上限、参数兼容性、实测状态与实测时间。
- **ConsentGate**：每次发送前展示供应商、模型、用途、数据范围、预览、Token 估算；同意记录含 `requestId + payloadHash`；重试复用同意且不重复发送；内容变化需重新同意。
- **传输方式**（本阶段明确，不含"服务端代理"）：
  1. **Browser Direct（默认）**：浏览器直接请求供应商；Key 与内容不经项目服务器。
  2. **Local Companion（可选，v1 不实现）**：用户主动在本机启动的代理进程，独立于项目服务器；需用户显式授权与端口/来源白名单；不得静默启用。
- **CORS**：阶段 4 用真实请求逐家实测；不支持者按"首版不支持 → Local Companion → 产品负责人决策"处理；**任何情况下不得未经确认改为项目服务器代理**。
- 证据系统、提示词注入防护、人物记忆详见 `AI-PIPELINE.md`。

---

## 8. 后端与部署

### 8.1 结论：v1 不保留 FastAPI

- 原方案后端仅有健康检查与公共配置，属于"为可能用到而预留"，无业务价值却引入运行时、容器、依赖与安全维护成本。
- 公共静态配置（支持的格式、供应商域名清单、版本号）直接作为构建期常量或静态 JSON 随前端发布。
- 健康检查由静态托管平台自身提供。
- 若未来确有公共 API（如帮助文档检索），需先提交必要性说明再立项。

### 8.2 部署形态

- 纯静态站点（`web/dist`）部署至支持自定义响应头的平台（Netlify / Vercel / Cloudflare Pages / Nginx，阶段 8 定案）。
- 必须配置：HSTS（有域名的前提）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy`（禁用不需要的能力）、`Content-Security-Policy`（见 `SECURITY.md`）、`Cross-Origin-Opener-Policy`、`Cross-Origin-Resource-Policy`。
- 不使用 Service Worker 缓存用户数据；仅可选缓存静态资源且需版本失效策略（v1 可不引入 SW）。
- 本地无后端时，用户直接打开部署地址即可使用；数据仍在浏览器内。

### 8.3 与 Local Companion 的边界

- 独立进程、独立仓库目录（未来 `companion/`），不与静态站点混合。
- 仅在用户手动启动并确认后使用；监听 `127.0.0.1`，校验 `Origin`，拒绝远程访问。
- 不承担任何云端职责，不收集数据；密钥仍由本地 Vault 提供，Companion 不落盘。
- 是否实现由阶段 4 CORS 实测结果决定，属于待确认决策（Q-CORS）。

---

## 9. 工程质量（摘要）

统一错误类型与错误码、脱敏日志、TypeScript 类型检查、Zod 运行时校验、数据库迁移测试、备份恢复测试、密文损坏测试、多联系人越权测试、大文件性能测试、依赖漏洞与许可证检查、键盘与无障碍测试、生产安全响应头检查。

**门禁**：`typecheck` / `lint` / `test` / `build` / `audit` 任一失败，阶段不得宣称验收通过。详见 `TESTING.md`。

---

## 10. 开发阶段

| 阶段 | 主题 |
| --- | --- |
| 0 | 架构审查与定稿（当前） |
| 1 | 工程基础设施与设计系统 |
| 2 | 本地数据、安全、加密、迁移与备份底座 |
| 3 | 聊天导入与数据管理 |
| 4 | 统一 AI 接入体系 |
| 5 | AI 关系分析 |
| 6 | AI 沟通顾问 |
| 7 | AI 人物模拟室 |
| 8 | 完整验收与部署 |

顺序理由、任务与验收标准见 `PHASES.md`。核心原则：**依赖方向决定顺序**——加密与数据底座先于导入，导入先于分析，Gateway 先于全部 AI 功能。

---

## 11. 风险与待实测（汇总）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 四家供应商 CORS 直连 | **待实测**（阶段 4） | 逐家最小请求探测，结果写入能力矩阵 |
| 各供应商 JSON 结构化输出支持度 | **待实测** | 不能仅凭文档断言 |
| Web Crypto 批量加解密吞吐 | **待实测**（阶段 2） | 以 10 万条消息为基线，确定分批与 Worker 策略 |
| CryptoKey 跨 Worker 结构化克隆 | **待实测** | 若不可用则改为 Worker 内派生/导入 |
| Dexie 批量写入 + 密文体积开销 | **待实测** | 影响每批条数与进度粒度 |
| 移动端 PBKDF2 60 万次耗时 | **待实测** | 超时可考虑参数调优并登记新版本 |
| 微信 / QQ 真实导出格式覆盖 | **待实测**（阶段 3） | 需真实脱敏样本；扩展名不可作为判据 |
| 编码识别（GBK/UTF-16/无 BOM） | **待实测** | 先 BOM + UTF-8 校验 + 用户手选兜底 |
| 提示词注入防护有效性 | **待实测**（阶段 4/7） | 建立注入语料回归集 |
| 浏览器配额与持久化行为差异 | **待实测** | Chrome/Edge/Safari 分别验证 |
| 加密后搜索性能 | **待实测**（阶段 5） | 解密后内存检索；超过阈值再引入索引方案 |

---

## 12. 文档索引

| 文档 | 内容 |
| --- | --- |
| `ARCHITECTURE.md` | 本文件：技术栈、模块职责、通信与部署 |
| `DATA-MODEL.md` | 实体、关系、加密字段、去重、溯源、删除、迁移、备份 |
| `PRIVACY.md` | 数据驻留、授权、边界与用户文案（唯一事实源） |
| `SECURITY.md` | 威胁模型、Vault 密码学规范、CSP、依赖与日志 |
| `IMPORT-SPEC.md` | 导入分层、编码/时间/类型处理、质检、增量、错误 |
| `AI-PIPELINE.md` | Gateway、Consent、证据、上下文、防注入、人物记忆 |
| `TESTING.md` | 质量门禁、测试矩阵、CI |
| `PHASES.md` | 9 阶段任务与验收标准、暂停条件 |
| `DECISIONS.md` | ADR：决策、替代方案、后果与成本、复核点 |
