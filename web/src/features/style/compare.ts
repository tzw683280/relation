import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import {
  careStylePattern,
  cleanFragment,
  DAY_MS,
  emotionPattern,
  hedgePattern,
  isTextMessage,
  share,
  timestamped,
  toSignalEvidence,
  type SignalEvidence,
} from '@/features/archive/signals'
import type { MetricConfidence } from '@/features/archive/metrics'

/**
 * 双方表达风格对比：分别统计「当前登录用户」和「当前联系人」在真实聊天中的表达行为。
 * 严格按 senderIsSelf 拆分消息，绝不把两个人混在一起；只描述可观察的语言行为，
 * 不做人格判定或心理诊断。所有数值都是一个方向上的百分比，量纲一致、可跨阶段比较。
 */

export type StyleCompareKey =
  'initiative' | 'directness' | 'emotion' | 'care' | 'rhythm' | 'richness'

export type StyleSide = 'self' | 'contact'

export interface StyleDimensionDefinition {
  key: StyleCompareKey
  label: string
  shortLabel: string
  definition: string
  basis: string
}

export const STYLE_DIMENSION_DEFINITIONS: ReadonlyArray<StyleDimensionDefinition> = [
  {
    key: 'initiative',
    label: '主动表达倾向',
    shortLabel: '主动性',
    definition: '谁更常先开口。静默超过 6 小时视为新一段对话，统计该方先开口的对话段占比。',
    basis: '该方先开口的对话段数 ÷ 双方全部对话段数',
  },
  {
    key: 'directness',
    label: '表达直接程度',
    shortLabel: '直接度',
    definition:
      '明确说出观点与需求的程度。统计该方消息中不含「可能 / 看情况 / 随便」等模糊词的比例。',
    basis: '不含模糊词的消息数 ÷ 该方文本消息数',
  },
  {
    key: 'emotion',
    label: '情绪表达倾向',
    shortLabel: '情绪',
    definition: '通过情绪词、语气词、表情或强烈标点表达感受的广度，只表示表达方式。',
    basis: '含情绪信号的消息数 ÷ 该方文本消息数',
  },
  {
    key: 'care',
    label: '关心表达方式',
    shortLabel: '关心',
    definition: '主动询问、提醒、支持、安慰等关心语言出现的广度，只统计说出口的关心。',
    basis: '含关心语言的消息数 ÷ 该方文本消息数',
  },
  {
    key: 'rhythm',
    label: '回应节奏',
    shortLabel: '回应',
    definition:
      '在做得到回应的消息轮次中，该方 1 小时内接续回应的比例。只衡量节奏，不衡量在意程度。',
    basis: '1 小时内回应的轮次 ÷ 该方可回应的轮次',
  },
  {
    key: 'richness',
    label: '语言表达丰富度',
    shortLabel: '丰富度',
    definition:
      '表达内容与用词的多样性。统计二字片段中去重后的比例，样本按时间均匀抽样以控制长度偏差。',
    basis: '不同二字片段的种类数 ÷ 全部二字片段数（最多均匀抽样 300 条消息）',
  },
]

export interface StyleDimensionMetric extends StyleDimensionDefinition {
  value: number | null
  confidence: MetricConfidence
  explanation: string
  /** 本次实际统计数字，例如「12/21 条消息含关心语言」。 */
  detail: string
  /** 该维度的有效分母（对话段数 / 消息数 / 回应轮次）。 */
  sample: number
  evidence: SignalEvidence[]
}

export interface StyleSideSample {
  textMessages: number
  spanDays: number
  firstAt: number | null
  lastAt: number | null
}

export interface StyleSideMetrics {
  side: StyleSide
  metrics: StyleDimensionMetric[]
  sample: StyleSideSample
  confidence: MetricConfidence
}

export interface StyleComparisonWindow {
  from: number | null
  to: number | null
  textMessages: number
  label: string
  derived: boolean
}

export interface StyleComparison {
  self: StyleSideMetrics
  contact: StyleSideMetrics
  window: StyleComparisonWindow
}

/** 语言丰富度均匀抽样的上限，避免回复多的一方被系统性低估。 */
export const RICHNESS_SAMPLE = 300

const DEFINITION_BY_KEY = new Map(STYLE_DIMENSION_DEFINITIONS.map((item) => [item.key, item]))

function definitionOf(key: StyleCompareKey): StyleDimensionDefinition {
  const found = DEFINITION_BY_KEY.get(key)
  if (!found) throw new Error(`缺少表达风格维度定义：${key}`)
  return found
}

function confidenceFor(sample: number, mediumAt: number, lowAt: number): MetricConfidence {
  if (sample >= mediumAt * 3) return 'high'
  if (sample >= mediumAt) return 'medium'
  if (sample >= lowAt) return 'low'
  return 'none'
}

function confidenceOfMessages(count: number): MetricConfidence {
  return confidenceFor(count, 40, 12)
}

function rate(part: number, total: number): number | null {
  return share(part, total)
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const upper = sorted[middle] ?? 0
  if (sorted.length % 2 === 1) return upper
  const lower = sorted[middle - 1] ?? upper
  return Math.round((lower + upper) / 2)
}

function pickEvenly<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items
  const step = items.length / limit
  const picked: T[] = []
  for (let index = 0; index < limit; index += 1) {
    const item = items[Math.floor(index * step)]
    if (item !== undefined) picked.push(item)
  }
  return picked
}

function sliceWindow(
  messages: AnalysisSourceMessage[],
  from: number | null,
  to: number | null,
): AnalysisSourceMessage[] {
  return messages.filter((message) => {
    // 指定时间窗口时，没有时间戳的消息无法确认范围，不参与统计。
    if (typeof message.timestamp !== 'number') return from === null && to === null
    if (from !== null && message.timestamp < from) return false
    if (to !== null && message.timestamp > to) return false
    return true
  })
}

interface Episode {
  first: AnalysisSourceMessage
  lastAt: number
}

/** 静默超过 6 小时视为新对话段；对话段由双方共同切分。 */
function splitEpisodes(timed: AnalysisSourceMessage[]): Episode[] {
  const episodes: Episode[] = []
  for (const message of timed) {
    const timestamp = message.timestamp ?? 0
    const current = episodes[episodes.length - 1]
    if (!current || timestamp - current.lastAt >= 6 * 3_600_000) {
      episodes.push({ first: message, lastAt: timestamp })
    } else {
      current.lastAt = timestamp
    }
  }
  return episodes
}

interface ReplyTiming {
  opportunities: number
  withinHour: number
  latencies: number[]
  evidence: AnalysisSourceMessage[]
}

/** 按“接收到对方消息后自己再发言”的轮次统计回应节奏。 */
function replyTimings(timed: AnalysisSourceMessage[]): Record<StyleSide, ReplyTiming> {
  const result: Record<StyleSide, ReplyTiming> = {
    self: { opportunities: 0, withinHour: 0, latencies: [], evidence: [] },
    contact: { opportunities: 0, withinHour: 0, latencies: [], evidence: [] },
  }
  for (let index = 1; index < timed.length; index += 1) {
    const previous = timed[index - 1]
    const current = timed[index]
    if (!previous || !current) continue
    if (previous.senderIsSelf === current.senderIsSelf) continue
    if (typeof previous.timestamp !== 'number' || typeof current.timestamp !== 'number') continue
    const side: StyleSide = current.senderIsSelf ? 'self' : 'contact'
    const bucket = result[side]
    bucket.opportunities += 1
    const latency = current.timestamp - previous.timestamp
    bucket.latencies.push(latency)
    if (latency >= 0 && latency <= 3_600_000) {
      bucket.withinHour += 1
      if (bucket.evidence.length < 3) bucket.evidence.push(current)
    }
  }
  return result
}

function richnessOf(own: AnalysisSourceMessage[]): {
  value: number | null
  detail: string
  evidence: SignalEvidence[]
} {
  if (own.length < 12) {
    return { value: null, detail: `${own.length} 条文本消息，不足以估算用词多样性`, evidence: [] }
  }
  const pool = pickEvenly(own, RICHNESS_SAMPLE)
  const unique = new Set<string>()
  let total = 0
  for (const message of pool) {
    const cleaned = cleanFragment(message.text)
    if (cleaned.length === 0) continue
    for (const segment of cleaned.split(' ')) {
      if (segment.length < 2) continue
      for (let start = 0; start + 2 <= segment.length; start += 1) {
        unique.add(segment.slice(start, start + 2))
        total += 1
      }
    }
  }
  if (total < 20) {
    return { value: null, detail: '有效二字片段过少，暂不估算', evidence: [] }
  }
  const examples = [...pool]
    .filter((message) => {
      const length = message.text.trim().length
      return length >= 8 && length <= 120
    })
    .slice(-3)
  return {
    value: Math.round((unique.size / total) * 100),
    detail: `均匀抽取 ${pool.length} 条消息，${unique.size}/${total} 个不同二字片段`,
    evidence: examples.map(toSignalEvidence),
  }
}

function sideMetrics(
  side: StyleSide,
  ownText: AnalysisSourceMessage[],
  episodes: Episode[],
  timings: ReplyTiming,
): StyleSideMetrics {
  const ownTimed = timestamped(ownText)
  const timestamps = ownTimed
    .map((message) => message.timestamp)
    .filter((value): value is number => typeof value === 'number')
  const firstAt = timestamps.length > 0 ? Math.min(...timestamps) : null
  const lastAt = timestamps.length > 0 ? Math.max(...timestamps) : null
  const spanDays =
    firstAt !== null && lastAt !== null
      ? Math.max(1, Math.floor((lastAt - firstAt) / DAY_MS) + 1)
      : 0
  const sample: StyleSideSample = {
    textMessages: ownText.length,
    spanDays,
    firstAt,
    lastAt,
  }

  const sideLabel = side === 'self' ? '你' : '对方'
  const messageConfidence = confidenceOfMessages(ownText.length)

  // 1. 主动表达倾向：该方先开口的对话段占比。
  const ownStarts = episodes.filter((episode) =>
    side === 'self' ? episode.first.senderIsSelf : !episode.first.senderIsSelf,
  )
  const initiativeValue = episodes.length >= 3 ? rate(ownStarts.length, episodes.length) : null

  // 2. 表达直接程度：不含模糊词的消息占比。
  const hedgeMessages = ownText.filter((message) => hedgePattern.test(message.text))
  const directMessages = ownText.filter((message) => !hedgePattern.test(message.text))
  const directnessValue = ownText.length >= 10 ? rate(directMessages.length, ownText.length) : null

  // 3. 情绪表达倾向。
  const emotionMessages = ownText.filter((message) => emotionPattern.test(message.text))
  const emotionValue = ownText.length >= 10 ? rate(emotionMessages.length, ownText.length) : null

  // 4. 关心表达方式。
  const careMessages = ownText.filter((message) => careStylePattern.test(message.text))
  const careValue = ownText.length >= 10 ? rate(careMessages.length, ownText.length) : null

  // 5. 回应节奏。
  const withinHour = rate(timings.withinHour, timings.opportunities)
  const rhythmValue = timings.opportunities >= 5 ? withinHour : null
  const medianMinutes = median(timings.latencies)
  const medianText =
    medianMinutes === null
      ? '暂无可计算的回应时长'
      : `中位回应间隔约 ${Math.max(0, Math.round(medianMinutes / 60_000))} 分钟`

  // 6. 语言表达丰富度。
  const richness = richnessOf(ownText)

  const metrics: StyleDimensionMetric[] = [
    initiativeValue === null
      ? {
          ...definitionOf('initiative'),
          value: null,
          confidence: 'none',
          explanation: `只有 ${episodes.length} 段可识别的对话，暂不足以比较谁更常先开口。`,
          detail: `${episodes.length} 段对话，样本不足`,
          sample: episodes.length,
          evidence: [],
        }
      : {
          ...definitionOf('initiative'),
          value: initiativeValue,
          confidence: confidenceFor(episodes.length, 10, 3),
          explanation: `${episodes.length} 段对话中，${sideLabel}先开口 ${ownStarts.length} 段。`,
          detail: `${ownStarts.length}/${episodes.length} 段对话由${sideLabel}发起`,
          sample: episodes.length,
          evidence: ownStarts.slice(-3).map((episode) => toSignalEvidence(episode.first)),
        },
    directnessValue === null
      ? {
          ...definitionOf('directness'),
          value: null,
          confidence: 'none',
          explanation: `${sideLabel}的文本消息不足 10 条，暂不计算表达直接程度。`,
          detail: `${ownText.length} 条文本消息，样本不足`,
          sample: ownText.length,
          evidence: [],
        }
      : {
          ...definitionOf('directness'),
          value: directnessValue,
          confidence: messageConfidence,
          explanation: `${ownText.length} 条消息中，${hedgeMessages.length} 条含模糊表达，其余直接表述。`,
          detail: `${ownText.length - hedgeMessages.length}/${ownText.length} 条消息为直接表述`,
          sample: ownText.length,
          evidence: directMessages.slice(-3).map(toSignalEvidence),
        },
    emotionValue === null
      ? {
          ...definitionOf('emotion'),
          value: null,
          confidence: 'none',
          explanation: `${sideLabel}的文本消息不足 10 条，暂不计算情绪表达倾向。`,
          detail: `${ownText.length} 条文本消息，样本不足`,
          sample: ownText.length,
          evidence: [],
        }
      : {
          ...definitionOf('emotion'),
          value: emotionValue,
          confidence: messageConfidence,
          explanation: `${ownText.length} 条消息中，${emotionMessages.length} 条含情绪词、语气或表情。`,
          detail: `${emotionMessages.length}/${ownText.length} 条消息含情绪信号`,
          sample: ownText.length,
          evidence: emotionMessages.slice(-3).map(toSignalEvidence),
        },
    careValue === null
      ? {
          ...definitionOf('care'),
          value: null,
          confidence: 'none',
          explanation: `${sideLabel}的文本消息不足 10 条，暂不计算关心表达。`,
          detail: `${ownText.length} 条文本消息，样本不足`,
          sample: ownText.length,
          evidence: [],
        }
      : {
          ...definitionOf('care'),
          value: careValue,
          confidence: messageConfidence,
          explanation: `${ownText.length} 条消息中，${careMessages.length} 条包含询问、提醒或支持类关心语言。`,
          detail: `${careMessages.length}/${ownText.length} 条消息含关心语言`,
          sample: ownText.length,
          evidence: careMessages.slice(-3).map(toSignalEvidence),
        },
    rhythmValue === null
      ? {
          ...definitionOf('rhythm'),
          value: null,
          confidence: 'none',
          explanation: `可识别的回应轮次只有 ${timings.opportunities} 次，暂不计算回应节奏。`,
          detail: `${timings.opportunities} 次回应轮次，样本不足`,
          sample: timings.opportunities,
          evidence: [],
        }
      : {
          ...definitionOf('rhythm'),
          value: rhythmValue,
          confidence: confidenceFor(timings.opportunities, 10, 5),
          explanation: `${timings.opportunities} 次可回应轮次中，${timings.withinHour} 次在 1 小时内接续；${medianText}。`,
          detail: `${timings.withinHour}/${timings.opportunities} 次在 1 小时内回应 · ${medianText}`,
          sample: timings.opportunities,
          evidence: timings.evidence.map(toSignalEvidence),
        },
    richness.value === null
      ? {
          ...definitionOf('richness'),
          value: null,
          confidence: 'none',
          explanation: `${sideLabel}的有效文本不足，暂不估算语言表达丰富度。`,
          detail: richness.detail,
          sample: ownText.length,
          evidence: [],
        }
      : {
          ...definitionOf('richness'),
          value: richness.value,
          confidence: messageConfidence,
          explanation: richness.detail,
          detail: richness.detail,
          sample: ownText.length,
          evidence: richness.evidence,
        },
  ]

  return {
    side,
    metrics,
    sample,
    confidence: messageConfidence,
  }
}

/**
 * 计算一个时间窗口内双方的六维表达风格。
 * 只使用真实消息与 senderIsSelf；任一方样本不足时该方对应维度为 null，绝不补 0。
 */
export function computeStyleComparison(
  messages: AnalysisSourceMessage[],
  options: { from?: number | null; to?: number | null; label?: string; derived?: boolean } = {},
): StyleComparison {
  const from = options.from ?? null
  const to = options.to ?? null
  const scoped = sliceWindow(messages, from, to)
  const text = scoped.filter(isTextMessage)
  const timed = timestamped(text)
  const episodes = splitEpisodes(timed)
  const timings = replyTimings(timed)

  return {
    self: sideMetrics(
      'self',
      timed.filter((message) => message.senderIsSelf),
      episodes,
      timings.self,
    ),
    contact: sideMetrics(
      'contact',
      timed.filter((message) => !message.senderIsSelf),
      episodes,
      timings.contact,
    ),
    window: {
      from,
      to,
      textMessages: text.length,
      label: options.label ?? '全部消息',
      derived: options.derived ?? false,
    },
  }
}
