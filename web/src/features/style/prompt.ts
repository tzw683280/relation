import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import type {
  StyleConfidence,
  StyleProfile,
  StyleStability,
  StyleTrait,
} from '@/features/style/types'

/**
 * 人物表达风格档案的批处理、提示词与解析。
 *
 * - 按消息的时间顺序连续分批，不随机抽样后宣称已分析完整聊天；
 * - 每批只发送该批真实消息（带消息 ID），解析时丢弃不属于该批的证据；
 * - 只归纳「对方」的表达特征，用户自己的消息仅作为一问一答的上下文。
 */

export const STYLE_BATCH_CHARS = 12_000
export const STYLE_BATCH_MESSAGES = 200
export const MAX_STYLE_BATCHES_PER_RUN = 6
const MAX_TRAITS_PER_GROUP = 14
const MAX_LIST_ITEMS = 12

export function chunkStyleMessages(
  messages: readonly AnalysisSourceMessage[],
): AnalysisSourceMessage[][] {
  const batches: AnalysisSourceMessage[][] = []
  let current: AnalysisSourceMessage[] = []
  let chars = 0
  for (const message of messages) {
    const length = (message.text?.trim().length ?? 0) + 80
    if (
      current.length > 0 &&
      (chars + length > STYLE_BATCH_CHARS || current.length >= STYLE_BATCH_MESSAGES)
    ) {
      batches.push(current)
      current = []
      chars = 0
    }
    current.push(message)
    chars += length
  }
  if (current.length > 0) batches.push(current)
  return batches
}

function transcriptLine(message: AnalysisSourceMessage): string {
  const text = message.text?.trim()
  const body = text || `[${message.kind ?? '非文本'}消息，未保存内容]`
  return `[${message.id}] ${message.timeLabel} ${message.sender}：${body}`
}

export function buildStylePrompt(args: {
  contactName: string
  messages: readonly AnalysisSourceMessage[]
  previous: StyleProfile | null
  batchIndex: number
  batchCount: number
}): { system: string; user: string } {
  const system = [
    `你是 Relation 的人物表达风格归纳助手。用户提供了自己和「${args.contactName}」的真实聊天片段（带真实消息 ID），你只归纳「${args.contactName}」在文字聊天中的表达特征。`,
    '',
    '必须遵守：',
    '1. 只描述能从文本直接观察到的表达方式；不推断人格、心理疾病、创伤或隐私，也不推断对方对用户的感情。',
    '2. 每条特征标注依据：observed 表示文本中可直接看到；inferred 表示样本有限、只能谨慎推断。',
    '3. frequency 用文字描述出现情况（例如「多次出现」「样本中约 3 条」），不得编造百分比。',
    '4. scenario 说明该特征出现的场景（日常闲聊、认真讨论、情绪波动时等）；无法判断时留空。',
    '5. evidenceIds 只能来自本批消息的方括号 ID；引用不存在的 ID 会被丢弃。',
    '6. 证据不足、无法判断的内容放入 unknown，不要编造。',
    '7. 不使用「外向」「内向」「付出型」等人格标签。',
    '8. 只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释文字。',
    '',
    'JSON 结构：',
    '{"summary":"2-3 句概括其文字表达方式，不做性格评价",',
    '"language":[{"text":"常用词、口头禅、句子长度、节奏、标点或表情使用习惯","basis":"observed|inferred","frequency":"出现情况","scenario":"适用场景","confidence":"high|medium|low","evidenceIds":["消息ID"]}],',
    '"communication":[{"text":"日常表达、幽默、关心他人、情绪表达、主动开启话题或回应习惯","basis":"observed|inferred","frequency":"出现情况","scenario":"适用场景","confidence":"high|medium|low","evidenceIds":["消息ID"]}],',
    '"stability":{"stable":["长期稳定特征"],"situational":["只在特定情境出现"],"frequent":["出现频率较高"],"insufficient":["证据不足"]},',
    '"unknown":["不足以判断的内容"]}',
  ].join('\n')

  const sections = [
    `联系人：${args.contactName}`,
    `这是第 ${args.batchIndex} / ${args.batchCount} 批消息（按时间顺序连续分批，不做随机抽样）。「我」是用户本人，「${args.contactName}」是要归纳的联系人。`,
  ]
  if (args.previous) {
    sections.push(
      '【已有人物风格档案摘要】',
      JSON.stringify({
        summary: args.previous.summary,
        language: args.previous.language.map((item) => item.text).slice(0, 10),
        communication: args.previous.communication.map((item) => item.text).slice(0, 10),
        stability: args.previous.stability,
      }),
      '请在已有档案基础上只补充本批新出现、且有证据支持的特征；已有稳定特征无需重复输出。',
    )
  }
  sections.push(
    `【本批聊天记录】共 ${args.messages.length} 条：`,
    args.messages.map(transcriptLine).join('\n'),
  )
  return { system, user: sections.join('\n') }
}

function extractJson(raw: string): unknown {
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
      // 继续尝试下一种提取方式。
    }
  }
  return null
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeBasis(value: unknown): 'observed' | 'inferred' {
  const key = asString(value).toLowerCase()
  return key.includes('observed') || key.includes('观察') || key.includes('fact') ? 'observed' : 'inferred'
}

function normalizeConfidence(value: unknown): StyleConfidence {
  const key = asString(value).toLowerCase()
  if (key === 'high' || key.includes('高')) return 'high'
  if (key === 'low' || key.includes('低')) return 'low'
  return 'medium'
}

function normalizeTraits(
  value: unknown,
  validIds: Set<string>,
  max = MAX_TRAITS_PER_GROUP,
): StyleTrait[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const traits: StyleTrait[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const text = asString(record.text ?? record['特征'] ?? record['内容'])
    if (!text || seen.has(text)) continue
    seen.add(text)
    const evidenceIds = Array.isArray(record.evidenceIds)
      ? record.evidenceIds
          .filter((id): id is string => typeof id === 'string' && validIds.has(id))
          .slice(0, 8)
      : []
    traits.push({
      text: clip(text, 200),
      basis: normalizeBasis(record.basis ?? record['依据']),
      frequency: clip(asString(record.frequency ?? record['频率']), 120),
      scenario: clip(asString(record.scenario ?? record['场景']), 120),
      confidence: normalizeConfidence(record.confidence ?? record['可信度']),
      evidenceIds,
    })
    if (traits.length >= max) break
  }
  return traits
}

function normalizeList(value: unknown, max = MAX_LIST_ITEMS): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const list: string[] = []
  for (const item of value) {
    const text = asString(item)
    if (!text || seen.has(text)) continue
    seen.add(text)
    list.push(clip(text, 160))
    if (list.length >= max) break
  }
  return list
}

function normalizeStability(value: unknown): StyleStability {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    stable: normalizeList(record.stable ?? record['稳定']),
    situational: normalizeList(record.situational ?? record['情境']),
    frequent: normalizeList(record.frequent ?? record['高频']),
    insufficient: normalizeList(record.insufficient ?? record['证据不足']),
  }
}

export interface StyleBatchResult {
  summary: string
  language: StyleTrait[]
  communication: StyleTrait[]
  stability: StyleStability
  unknown: string[]
}

/** 解析单批结果；没有可用特征时明确失败，不保存空档案。 */
export function parseStyleResponse(raw: string, validIds: Set<string>): StyleBatchResult {
  const parsed = extractJson(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('模型返回的内容不是合法 JSON，请重试或换一个模型。')
  }
  const record = parsed as Record<string, unknown>
  const result: StyleBatchResult = {
    summary: clip(asString(record.summary ?? record['概述']), 400),
    language: normalizeTraits(record.language ?? record['语言习惯'], validIds),
    communication: normalizeTraits(record.communication ?? record['沟通风格'], validIds),
    stability: normalizeStability(record.stability ?? record['表达稳定性']),
    unknown: normalizeList(record.unknown ?? record['未知']),
  }
  if (
    !result.summary &&
    result.language.length === 0 &&
    result.communication.length === 0
  ) {
    throw new Error('模型没有给出可用的表达特征，请重试或换一个模型。')
  }
  return result
}

function mergeTraits(previous: StyleTrait[], next: StyleTrait[], now: string): StyleTrait[] {
  const merged = [...previous]
  const index = new Map(merged.map((trait, position) => [trait.text, position]))
  for (const trait of next) {
    const position = index.get(trait.text)
    if (position === undefined) {
      if (merged.length >= MAX_TRAITS_PER_GROUP) continue
      index.set(trait.text, merged.length)
      merged.push({ ...trait, updatedAt: now })
      continue
    }
    const existing = merged[position]
    if (!existing) continue
    // 已有稳定特征不因一批新消息被推翻；只补充证据与更完整的描述。
    merged[position] = {
      ...existing,
      frequency: existing.frequency || trait.frequency,
      scenario: existing.scenario || trait.scenario,
      evidenceIds: [...new Set([...existing.evidenceIds, ...trait.evidenceIds])].slice(0, 10),
      confidence:
        existing.confidence === 'high' || trait.confidence === 'high'
          ? 'high'
          : existing.confidence === 'low' && trait.confidence === 'low'
            ? 'low'
            : 'medium',
      basis: existing.basis === 'observed' || trait.basis === 'observed' ? 'observed' : 'inferred',
      updatedAt: now,
    }
  }
  return merged
}

function mergeList(previous: string[], next: string[]): string[] {
  return [...new Set([...previous, ...next])].slice(0, MAX_LIST_ITEMS)
}

/** 把一批结果合并进现有档案；历史特征保留，只增补有新证据的内容。 */
export function mergeStyleProfile(
  previous: StyleProfile | null,
  batch: StyleBatchResult,
  now: string,
): StyleProfile {
  const base: StyleProfile = previous ?? {
    version: 1,
    summary: '',
    language: [],
    communication: [],
    stability: { stable: [], situational: [], frequent: [], insufficient: [] },
    unknown: [],
    updatedAt: now,
  }
  return {
    version: 1,
    summary: base.summary || batch.summary,
    language: mergeTraits(base.language, batch.language, now),
    communication: mergeTraits(base.communication, batch.communication, now),
    stability: {
      stable: mergeList(base.stability.stable, batch.stability.stable),
      situational: mergeList(base.stability.situational, batch.stability.situational),
      frequent: mergeList(base.stability.frequent, batch.stability.frequent),
      insufficient: mergeList(base.stability.insufficient, batch.stability.insufficient),
    },
    unknown: mergeList(base.unknown, batch.unknown),
    updatedAt: now,
  }
}

/** 判断档案是否已经包含某个特征文本（用于展示“新增/稳定”）。 */
export function profileTraitCount(profile: StyleProfile | null): number {
  if (!profile) return 0
  return profile.language.length + profile.communication.length
}
