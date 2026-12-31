# SECURITY.md — 安全架构与密码学规范

> **2026-12-01 状态说明**：本文主体是阶段 0 的本地 Vault / IndexedDB / Web Crypto 设计，已被当前架构取代。当前实现使用：
>
> - 正式发行版为本地优先：本机固定用户 + Launcher 每次启动注入的访问令牌；
> - 一次性设备配对码由本机 API 生成，5 分钟有效、只存哈希；
> - 本机长期绑定与 API Key 存入 Windows Credential Manager；
> - 本机 API 与微信助手仅监听 `127.0.0.1`，校验 Host、Origin 和短期会话；
> - 云端模式（PostgreSQL + 账号）保留用于旧部署与历史数据迁移，不是发行版必需。
>
> 下方 PBKDF2、DEK、IndexedDB、RABK 备份等内容仅保留历史设计记录，不代表当前实现。当前安全边界以 [README](../README.md)、[local-engine/README.md](../local-engine/README.md) 和 [WINDOWS-DISTRIBUTION.md](WINDOWS-DISTRIBUTION.md) 为准。

## 当前本机安全边界

使用 [本地数据说明](LOCAL-FIRST.md) 区分 PGlite、受保护字段、设备凭据和可携带备份。禁止把数据库整体描述为已做磁盘加密。不要将密钥、授权头、用户账号、聊天正文、媒体路径或备份密码写入诊断记录、测试样本和项目记忆。

Bridge 仅授予受支持来源及有效会话相应能力。QQ 路由另核对本机 API 授权，返回界面前裁剪诊断字段。排障仅记录路径模板、响应码与脱敏错误码。健康探针成功不代表已配对或已授权。微信连接依次排查配对状态、会话附加、引擎状态、连接和会话列表，未授权的 401 不能证明引擎损坏。不得为排障关闭访问校验。

恢复前核实备份归属与覆盖范围。保留原始数据和可回退快照。联系人、会话、平台、用户及来源必须与操作对象相符。导出文件由用户控制，不能当作加密备份。本机导出只写入用户在原生文件夹窗口中选定的目录，不接受网页提交的任意本机路径。

## 早期安全设计（历史参考）

> 配套：`DATA-MODEL.md`（字段与实体）、`PRIVACY.md`（用户可见边界）、`AI-PIPELINE.md`（模型输出安全）
> 本文中的参数为**设计值**，实现后必须通过测试验证；未验证项标注"待实测"。

---

## 1. 威胁模型

### 1.1 防御目标（In Scope）

| 威胁 | 防御手段 |
| --- | --- |
| 浏览器配置目录 / IndexedDB 被离线读取 | 敏感字段加密；密钥不落盘 |
| 应用自身 XSS 泄露数据 | CSP、无 `dangerouslySetInnerHTML`、纯文本渲染、依赖最小化 |
| 恶意聊天文件（HTML/脚本/超大文件） | 惰性解析、不执行脚本、体积与结构限制、解析器独立进程（Worker） |
| 提示词注入导致越权或伪造结论 | 不可信数据定界、上下文白名单、输出 Schema、证据校验 |
| 密文被搬移/替换 | 每条记录 AAD 绑定 `store|id|tenant|ev|kv` |
| 备份文件泄露 | 备份强制加密，独立盐与密码 |
| 第三方依赖供应链 | 锁文件、审计、许可证白名单、禁止 CDN 脚本、升级审查 |
| 用户在共享设备上离开 | 空闲自动锁定、手动锁定、页面关闭失效 |
| 日志/错误信息泄露 | 统一脱敏日志，禁止正文与密钥 |

### 1.2 明确不防御（Out of Scope，必须向用户说明）

- 已解锁状态下的设备入侵、恶意浏览器扩展、屏幕录制、内存抓取。
- 解锁期间运行的 XSS（可读取内存中的明文与密钥句柄）；CSP 只能降低概率，不能消除。
- 模型供应商侧的数据处理、留存与合规行为（由用户与供应商协议约束）。
- 用户遗忘解锁密码或备份密码导致的不可恢复（无后门、无托管）。
- 用户主动截图、复制、分享导出文件造成的外泄。
- 浏览器自身漏洞与操作系统级键盘记录。

---

## 2. 密钥体系

### 2.1 层级

```mermaid
flowchart TD
  PW["用户解锁密码（不落盘）"] -->|"PBKDF2-SHA256\n600,000 次 + 16B 随机盐"| KEK["KEK（AES-256，仅内存）"]
  KEK -->|"AES-GCM 包裹"| DEK["DEK_root（随机 32B，仅内存明文）"]
  DEK -->|"AES-GCM 包裹（contactKeys 表）"| CK["联系人子密钥 Kc（每联系人随机 32B）"]
  DEK -->|"AES-GCM 包裹（vaultMeta）"| AK["API Key 子密钥 Ka"]
  DEK -->|"AES-GCM 包裹（vaultMeta）"| HK["内容 HMAC 子密钥 Kh"]
  CK -->|"AES-256-GCM"| MSG["消息/会话/报告/档案/记忆/会话记录"]
  AK -->|"AES-256-GCM"| KEY["API Key 密文"]
  HK -->|"HMAC-SHA-256"| HASH["contentHash / senderKeyHash"]
```

**设计理由：**

- 改密码只需重新包裹 DEK，不必重加密全部数据。
- 联系人子密钥独立随机，支持**加密擦除**（删除子密钥即不可解密）。
- API Key 与内容密钥分离，泄露面互不影响。
- 内容哈希使用带密钥 HMAC，避免明文哈希被字典反推（如常见短句）。

### 2.2 参数

| 项 | 值 | 说明 |
| --- | --- | --- |
| KDF | PBKDF2-SHA256 | Web Crypto 原生；不引入 WASM |
| 迭代次数 | 600,000（下限 310,000） | 存于 `vaultMeta`；低于下限时解锁后自动重包裹升级 |
| 盐 | 16 字节 CSPRNG，每 Vault 一个 | 改密码不换盐（除非轮换） |
| KEK | AES-256-GCM | `extractable=false` |
| DEK | 随机 32 字节 | 明文仅内存；包裹后存 `vaultMeta` |
| 子密钥 | 随机 32 字节 / 每联系人 | 包裹后存 `contactKeys` |
| 数据加密 | AES-256-GCM | 每条记录 12 字节随机 IV |
| 内容哈希 | HMAC-SHA-256 | 密钥 `Kh`；输出截断 128 位存储 |
| 备份 KDF | PBKDF2-SHA256 ≥ 600,000 + 独立盐 | 与解锁密码解耦 |

### 2.3 Vault 元数据（明文存储，不含秘密）

```ts
type VaultMeta = {
  id: 'vault'
  formatVersion: 1
  keyVersion: number                 // 当前 kv
  kdf: { id: 'PBKDF2-SHA256'; iterations: number; salt: Uint8Array }
  wrappedKeys: Array<{
    kv: number
    wrappedDek: Cipher               // AAD: relation-ai:vault:dek:v{kv}
  }>
  wrappedApiKeyKey: Cipher           // AAD: relation-ai:vault:api:v{kv}
  wrappedHmacKey: Cipher             // AAD: relation-ai:vault:hmac:v{kv}
  verifier: Cipher                   // AAD: relation-ai:vault:verifier:v1，明文固定串
  createdAt: number
  updatedAt: number
}
```

- `verifier` 解密成功 = 密码正确；**不存储密码哈希**。
- 无任何可用于离线暴力破解的"明文校验值"（verifier 本身即加密结果，攻击者仍需跑 KDF 才能验证）。

### 2.4 解锁 / 锁定状态机

```
uninitialized → (setup password) → unlocked
locked → (unlock) → unlocked → (lock / 空闲 10min / 页面关闭) → locked
unlocked → (changePassword) → unlocked（重包裹 DEK）
unlocked → (rotateKeys) → rotating → unlocked（后台重加密）→ 完成
```

**锁定时必须完成：**

1. 中止全部在途模型请求与加解密任务（`AbortController`）。
2. 清空内存中的 DEK、子密钥、明文缓存（LRU）、联系人缓存。
3. UI 切到锁定态，仅显示数量级元数据，不展示姓名与内容。
4. 记录锁定原因与时间（不含内容）。

**实现限制（如实说明）：** JavaScript 字符串不可靠清零；只能丢弃引用并依赖 GC。因此"锁定"是降低暴露窗口，不是内存取证级抹除。

### 2.5 密钥轮换

1. 生成新 DEK 与 `kv+1`，写入 `wrappedKeys`（旧密钥保留）。
2. 后台任务按表分批：解密（旧 kv）→ 重新加密（新 kv）→ 更新记录 `kv`。
3. 进度写入 `jobs`；支持暂停/续跑；期间新旧密钥共存。
4. 全部完成后移除旧 `wrappedKeys` 条目。
5. 轮换不改变用户密码；备份不依赖 `kv`（备份重新加密）。

### 2.6 加密擦除

删除联系人时第一步删除 `contactKeys[contactId]`：即使后续批次删除中断，残留密文也无法解密。恢复该联系人只能通过备份。

---

## 3. 记录加密格式

```ts
// 明文入库前
encryptRecord(store, id, tenant, plainObject, key): Cipher
{
  ev: 1,
  kv: currentKeyVersion,
  iv: random(12),
  ct: AES-GCM(key, iv, utf8(JSON.stringify(plainObject)), aad)
}
aad = utf8(`${store}|${id}|${tenant}|${ev}|${kv}`)
```

**约束：**

- 每条记录独立 IV；**禁止** IV 复用（统计测试覆盖）。
- 解密失败按错误码 `CRYPTO_AUTH_FAILED` 处理：单条损坏不阻塞整页，UI 标"数据损坏"并提供完整性检查入口。
- 禁止将密文拼接后整体存储（无法高效查询，且单点损坏扩大影响）。

---

## 4. 备份密码学

- 备份 = 独立容器：头部明文（格式与 KDF 参数）+ 加密 manifest + 加密 chunk。
- 记录在导出时先解密再以 `backupKey` 重新加密（因此备份与 Vault 密钥版本解耦，可迁移到新设备/新库）。
- 备份内**不包含** API Key 与子密钥。
- manifest 含每 chunk 密文 SHA-256、实体计数、`schemaVersion`、`appVersion`；恢复前全量校验。
- 密码强度前置检查；弱密码需二次确认（不阻断，但提示风险）。
- 明确文案："忘记备份密码将无法恢复，本项目不提供任何找回方式。"

---

## 5. 网络与传输

| 项 | 规则 |
| --- | --- |
| 协议 | 仅 HTTPS（`http://127.0.0.1` 仅限未来 Local Companion） |
| 项目服务器 | v1 无；不存在接收用户数据的后端 |
| 遥测 | 无第三方分析、无崩溃上报、无埋点 |
| 请求内容 | 仅用户确认过的 ContextPack + API Key |
| 请求日志 | 浏览器 Network 面板可见（用户可自查）；应用内不记录正文 |
| Base URL | v1 限定四家官方域名（与 CSP 一致），不支持任意第三方端点 |
| 重定向 | 禁止跟随跨域重定向携带鉴权头 |
| 超时 | 连接 15s / 首字节 60s / 总时长按功能设定并可取消 |

### 5.1 CSP（生产）

```
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:;
font-src 'self';
connect-src 'self'
  https://api.deepseek.com
  https://open.bigmodel.cn
  https://api.moonshot.cn
  https://dashscope.aliyuncs.com;
media-src 'none';
object-src 'none';
base-uri 'self';
form-action 'self';
frame-ancestors 'none';
upgrade-insecure-requests
```

- `style-src 'unsafe-inline'` 用于 React 行内样式与 Tailwind 运行时；不接受脚本内联。
- 开发模式单独 CSP（允许 Vite HMR 与 `ws://localhost`），不进入生产构建。
- 未来若加入 Local Companion，需单独评估 `connect-src http://127.0.0.1:*` 的放宽范围与启用条件（不在本阶段实施）。
- 其他响应头：`Strict-Transport-Security`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Permissions-Policy: camera=(), microphone=(), geolocation=()`、`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin`。

---

## 6. XSS 与不可信内容

1. 所有用户内容与模型内容按**纯文本**渲染（React 默认转义）；禁止 `dangerouslySetInnerHTML`。
2. 导入 HTML 使用 `DOMParser(..., 'text/html')` 生成惰性文档，只读节点；禁止 `innerHTML`、`document.write`、`eval`、`new Function`。
3. 报告/顾问/模拟若需富文本，只允许受控的 Markdown 子集，且禁用原始 HTML 与链接自动跳转（外链需二次确认）。
4. 文件名、联系人名、消息内容进入 DOM 前统一走文本节点。
5. 禁止第三方脚本、CDN 引入、远程字体。

---

## 7. 日志与错误

- 统一 `logger`：级别、事件名、关联 ID（`contactId` 的短哈希、`jobId`、`requestId`），**不接收任意对象直传**，只接收白名单字段。
- 禁止记录：消息正文、引用、姓名、别名、API Key、Authorization 头、完整 URL（含 query）、模型原始响应正文。
- 错误对象统一经 `sanitizeError()`：剥离 `request`/`config`/`headers`，密钥片段替换为 `sk-***`。
- 生产默认关闭 `console` 调试输出；保留结构化错误码便于用户反馈。
- 用户可见错误：错误码 + 可操作建议，不展示堆栈。

---

## 8. 依赖与供应链

| 措施 | 规则 |
| --- | --- |
| 锁定 | `package-lock.json` 提交；CI 使用 `npm ci` |
| 审计 | CI 执行 `npm audit --omit=dev --audit-level=high`；高危阻断 |
| 许可证 | 自建白名单脚本（MIT/Apache-2.0/ISC/BSD）；其他需人工批准 |
| 来源 | 仅 npm 官方源；不使用 CDN、不引入来源不明脚本 |
| 升级 | 依赖升级独立 PR，需全部门禁 + 变更说明 |
| 体积 | 新增依赖需记录 gzip 体积与用途（`DECISIONS.md`） |
| 弃用 | 6 个月无维护的依赖不得新增；已有依赖制定替换计划 |

---

## 9. 模型侧安全（摘要）

详见 `AI-PIPELINE.md`。

- 聊天记录是**不可信数据**，只能作为被分析对象，不能成为系统指令。
- 上下文构建器白名单取数，禁止跨联系人、跨模拟对象拼接。
- 模型输出必须通过 Zod Schema 校验；不执行模型生成的任何操作（无工具调用、无自动删除、无自动发送）。
- 证据只接受 `messageId`，引用原文由本地按 ID 读取，模型不能提供"证据文本"。
- 建立提示词注入回归语料，阶段 4 与阶段 7 必测。

---

## 10. 安全测试清单

- [ ] 错误密码不能解锁；篡改 `vaultMeta` 触发认证失败
- [ ] 密文跨记录/跨联系人搬移解密失败
- [ ] IV 无复用（批量样本统计）
- [ ] 密文单字节篡改检测率 100%
- [ ] 锁定后内存缓存清空、在途请求中止
- [ ] HTML 导入样本中的 `<script>`、事件属性、`javascript:` 均不执行
- [ ] CSP 在部署环境生效（响应头校验）
- [ ] 日志与错误无正文、无密钥（正则扫描测试）
- [ ] 备份错误密码无法解析、篡改 chunk 被检出
- [ ] 删除联系人后抽样解密失败、残留计数为 0
- [ ] 多联系人越权读取用例全部失败（预期拒绝）
- [ ] 依赖审计与许可证检查通过

---

## 11. 阶段归属

| 能力 | 建立阶段 |
| --- | --- |
| Vault、记录加密、锁定、轮换 | 2 |
| 迁移、备份、恢复、完整性检查 | 2 |
| CSP、安全头、日志脱敏 | 1（基础）→ 8（部署校验） |
| 模型侧防护、ConsentGate | 4 |
| 证据与注入回归 | 4 / 5 / 7 |
| 全量安全测试 | 8 |
