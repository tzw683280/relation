import type { Scope } from '@/features/analysis/reuse'
import { requestChatCompletion, type ResolvedAnalysisProvider } from '@/features/analysis/provider'
import type { ThinkingLevel } from '@/features/analysis/model-params'
import {
  applyMemoryUpdate,
  fetchPendingMessages,
  memoryCategoryLabels,
  type ApplyMemoryUpdateResult,
  type MemoryCandidate,
  type MemoryCategory,
  type MemoryConfidence,
  type MemoryScope,
  type MemoryStatus,
  type PendingMemoryMessage,
} from '@/features/memory/api'

/**
 * 长期记忆提取。
 *
 * - 只处理「尚未用于记忆提取」的新消息（后端按 memory_covered_messages 增量返回）；
 * - 复用现有 BYOK 模型请求链路，不新增供应商、不上传全部聊天记录；
 * - 只提取对理解人物和关系有持续价值的信息，不把普通聊天塞进记忆；
 * - AI 只能提出「长期观察 / AI 推断 / 尚待确认」，不能自称已确认；
 * - 提取失败不阻断分析结果，由调用方决定是否提示。
 */

const MAX_MESSAGES = 40
const MAX_CHARS = 9000
const MAX_CONTENT_CHARS = 160
const MIN_MESSAGES = 4

const CATEGORY_KEYS = Object.keys(memoryCategoryLabels) as MemoryCategory[]

function categoryFrom(value: unknown): MemoryCategory | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if ((CATEGORY_KEYS as string[]).includes(text)) return text as MemoryCategory
  for (const key of CATEGORY_KEYS) {
    if (memoryCategoryLabels[key] === text) return key
  }
  return null
}

function scopeFrom(value: unknown): MemoryScope | null {
  if (value === 'self' || value === 'contact' || value === 'relationship') return value
  if (typeof value === 'string') {
    if (value.includes('我的') || value.includes('自我')) return 'self'
    if (value.includes('关系')) return 'relationship'
    if (value.includes('联系人') || value.includes('对方')) return 'contact'
  }
  return null
}

function confidenceFrom(value: unknown): MemoryConfidence {
  return value === 'high' || value === 'low' ? value : 'medium'
}

function statusFrom(value: unknown): MemoryStatus {
  // AI 永远不能输出 confirmed；不合法或缺失时按长期观察处理。
  if (value === 'pending') return 'pending'
  if (value === 'inferred') return 'inferred'
  return 'observed'
}

function parseJson(raw: string): unknown {
  const text = raw.trim()
  const candidates = [text]
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced?.[1]) candidates.push(fenced[1])
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      // 继续尝试下一种形态
    }
  }
  return null
}

export interface ExtractedMemory {
  candidate: MemoryCandidate
  evidenceIndexes: number[]
}

export function normalizeExtraction(
  raw: unknown,
  messages: PendingMemoryMessage[],
): MemoryCandidate[] {
  if (!raw || typeof raw !== 'object') return []
  const record = raw as Record<string, unknown>
  const list = Array.isArray(record.memories) ? record.memories : []
  const result: MemoryCandidate[] = []
  const seen = new Set<string>()
  for (const item of list.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const scope = scopeFrom(row.scope)
    const category = categoryFrom(row.category)
    const content = typeof row.content === 'string' ? row.content.replace(/\s+/g, ' ').trim() : ''
    if (!scope || !category || content.length < 4) continue
    const clipped = content.slice(0, MAX_CONTENT_CHARS)
    const key = `${scope}|${category}|${clipped}`
    if (seen.has(key)) continue
    const indexes = Array.isArray(row.evidenceIndexes)
      ? row.evidenceIndexes.filter(
          (value): value is number => typeof value === 'number' && Number.isInteger(value),
        )
      : []
    const refs = [...new Set(indexes)].flatMap((index) => messages[index - 1] ?? [])
    if (
      !refs.length ||
      (scope === 'self' && !refs.some((m) => m.senderIsSelf)) ||
      (scope === 'contact' && !refs.some((m) => !m.senderIsSelf))
    )
      continue
    seen.add(key)
    const dates = new Set(refs.map((m) => new Date(m.sentAt).toDateString()))
    const confidence = confidenceFrom(row.confidence)
    result.push({
      scope,
      category,
      content: clipped,
      detail: typeof row.detail === 'string' ? row.detail.slice(0, 800) : null,
      status: refs.length === 1 ? 'pending' : statusFrom(row.status),
      confidence:
        refs.length === 1 ? 'low' : confidence === 'high' && dates.size < 2 ? 'medium' : confidence,
      evidenceMessageIds: refs.map((m) => m.id),
    })
  }
  return result
}

function buildTranscript(messages: PendingMemoryMessage[]): string {
  let used = 0
  const lines: string[] = []
  messages.forEach((message, index) => {
    const text = message.text.replace(/\s+/g, ' ').trim().slice(0, 500)
    if (!text) return
    if (used + text.length > MAX_CHARS && lines.length > 0) return
    used += text.length
    const alias = message.senderIsSelf ? '我' : message.sender || '对方'
    lines.push(
      `#${index + 1} ${new Date(message.sentAt).toLocaleDateString('zh-CN')} ${alias}：${text}`,
    )
  })
  return lines.join('\n')
}

const SYSTEM_PROMPT = `你是 Relation 的长期记忆整理器。你的任务是从新增聊天中提取「值得长期保存」的信息，帮助以后更好地理解用户、联系人和双方关系。

只输出 JSON：{"memories":[...]}，不要输出任何解释。

每条记忆字段：
- scope：self（关于用户自己的稳定特征）| contact（关于对方/联系人的稳定特征）| relationship（双方互动模式、重要事件、关系变化）
- category：expression_style 表达风格 | communication_habit 沟通习惯 | preference 兴趣偏好 | important_event 重要事件 | interaction_pattern 互动模式 | relationship_change 关系变化 | unmet_need 需求与期待 | boundary 边界与底线 | commitment 承诺与约定 | other 其他
- content：一句具体、可验证的中文描述，不超过 120 字
- detail：可选的补充说明
- confidence：high | medium | low
- status：observed 长期观察 | inferred AI 推断 | pending 尚待确认
- evidenceIndexes：支持这条记忆的消息编号数组，必须来自给定聊天

硬性规则：
1. 只保存对理解人物和关系有持续价值的信息；可从日常对话中观察性格倾向、表达习惯、沟通风格、情绪表达、关系需求、偏好、冲突处理、互动习惯、价值关注和长期变化。有依据才写，不能从一次对话概括长期规律。重复跨日表现才可 high，有一定规律用 medium，初步迹象用 low。群聊中的个别发言不能代表整个群体。
2. 不要输出 confirmed（用户确认只能由用户操作）。
3. 不确定、可能变化、只出现过一次的信息用 pending；根据语气/上下文推测且没有直接证据的用 inferred。
4. 不要做人格诊断、心理疾病判断、道德评价；不要使用「自恋型」「回避型人格」等标签。
5. 不要提取密码、密钥、身份证、银行卡、住址、精确位置等敏感信息。
6. 不要编造聊天中不存在的事实；每条必须有 evidenceIndexes。
7. self 只写用户自己的表达习惯、偏好和长期变化，不要写对方；contact 只写对方；relationship 写双方互动。
8. 去重：同一件事只输出一条；最多 20 条。`

export interface ExtractMemoryInput {
  scope?: Scope
  provider: ResolvedAnalysisProvider
  contactName: string
  platform: string | null
  isGroup: boolean
  messages: PendingMemoryMessage[]
  thinkingLevel?: ThinkingLevel
  signal?: AbortSignal
}

export async function extractMemoryCandidates(
  input: ExtractMemoryInput,
): Promise<MemoryCandidate[]> {
  if (input.messages.length === 0) return []
  const parseCandidates = (text: string) => {
    const raw = parseJson(text)
    const list = (raw as { memories?: unknown } | null)?.memories
    const candidates = normalizeExtraction(raw, input.messages)
    if (!Array.isArray(list) || (list.length && !candidates.length)) {
      throw new Error('记忆返回结构无效，本批不推进覆盖进度。')
    }
    return candidates
  }
  const transcript = buildTranscript(input.messages)
  if (!transcript.trim()) return []
  const platformLabel =
    input.platform === 'qq' ? 'QQ' : input.platform === 'wechat' ? '微信' : '其他'
  const completion = await requestChatCompletion({
    tracking: input.scope && {
      ...input.scope,
      stage: 'long-memory',
      background: true,
      validate: (text) => {
        parseCandidates(text)
        return true
      },
    },
    config: input.provider.config,
    body: {
      model: input.provider.model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            `对话对象：${input.contactName}（${platformLabel}${input.isGroup ? '群聊' : '联系人'}）`,
            '以下是新增聊天记录；请只基于这些内容提取长期记忆：',
            '',
            transcript,
          ].join('\n'),
        },
      ],
      max_tokens: 1800,
      stream: false,
    },
    thinkingLevel: input.thinkingLevel,
    signal: input.signal,
  })
  if (!completion.ok) throw new Error(completion.message)
  if (completion.truncated) {
    throw new Error('模型记忆输出达到上限，本批不推进覆盖进度。')
  }
  return parseCandidates(completion.content)
}

export interface AutoUpdateMemoryInput {
  token: string
  provider: ResolvedAnalysisProvider
  contactId: string
  contactName: string
  platform: string | null
  isGroup: boolean
  trigger: 'analysis' | 'manual' | 'archive'
  /** 同一分析会话传 sessionId，保证重复调用不会重复写入。 */
  sourceId?: string
  messageIds?: readonly string[]
  thinkingLevel?: ThinkingLevel
  signal?: AbortSignal
}

export interface AutoUpdateMemoryResult {
  skipped: boolean
  reason?: string
  extracted: number
  pendingMessages: number
  result?: ApplyMemoryUpdateResult
}

/**
 * 增量更新一个联系人的长期记忆。
 * 没有足够新消息时直接跳过；即使没有提取到记忆，也会推进已覆盖消息，
 * 避免下次重复发送同一批聊天。
 */
export async function autoUpdateMemories(
  input: AutoUpdateMemoryInput,
): Promise<AutoUpdateMemoryResult> {
  if (input.messageIds?.length === 0) return { skipped: true, extracted: 0, pendingMessages: 0 }
  // Keep adjacent exchanges together across the whole analysis period at the same input budget.
  const ids = input.messageIds && [...new Set(input.messageIds)]
  const windows =
    ids && ids.length > MAX_MESSAGES
      ? Array.from({ length: MAX_MESSAGES / 4 }, (_, i) => {
          const start = Math.round((i * (ids.length - 4)) / (MAX_MESSAGES / 4 - 1))
          return ids.slice(start, start + 4)
        }).flat()
      : ids
  const pending = await fetchPendingMessages(
    input.token,
    input.contactId,
    MAX_MESSAGES,
    input.signal,
    windows,
  )
  if (pending.items.length < MIN_MESSAGES) {
    return {
      skipped: true,
      reason: pending.items.length === 0 ? '没有新的聊天记录' : '新增消息太少，暂不更新',
      extracted: 0,
      pendingMessages: pending.items.length,
    }
  }
  let chars = 0
  const messages = pending.items.slice(0, MAX_MESSAGES).filter((message) => {
    const size = message.text.replace(/\s+/g, ' ').trim().slice(0, 500).length
    if (!size || chars + size > MAX_CHARS) return false
    chars += size
    return true
  })
  if (!messages.length)
    return { skipped: true, extracted: 0, pendingMessages: pending.items.length }
  const candidates = await extractMemoryCandidates({
    scope: { token: input.token, contactId: input.contactId, context: [input.platform, messages] },
    provider: input.provider,
    contactName: input.contactName,
    platform: input.platform,
    isGroup: input.isGroup,
    messages,
    thinkingLevel: input.thinkingLevel,
    signal: input.signal,
  })
  const result = await applyMemoryUpdate(
    input.token,
    {
      contactId: input.contactId,
      sourceKind: input.trigger === 'analysis' ? 'analysis_session' : input.trigger,
      sourceId: input.sourceId ?? `${input.trigger}:${input.contactId}:${Date.now()}`,
      candidates,
      coveredMessageIds: messages.map((message) => message.id),
    },
    input.signal,
  )
  return {
    skipped: false,
    extracted: candidates.length,
    pendingMessages: messages.length,
    result,
  }
}
