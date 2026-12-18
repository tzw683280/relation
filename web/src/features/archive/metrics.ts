import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import type { ArchiveBaseline, ArchiveStageRecord } from '@/features/archive/types'
import {
  conflictPattern,
  DAY_MS,
  dayKey,
  emotionPattern,
  isTextMessage,
  needPattern,
  repairPattern,
  share,
  timestamped,
  toSignalEvidence,
  type SignalEvidence,
} from '@/features/archive/signals'

/**
 * 六维结构化指标：全部由真实聊天记录按固定口径计算，不调用模型、不生成主观评分。
 * value 为 0-100 的行为表现强度（百分比），null 表示样本不足，绝不补 0。
 */

export type RadarDimensionKey =
  'initiative' | 'frequency' | 'emotion' | 'care' | 'conflict' | 'needs'

export type MetricDirection = 'up' | 'down' | 'stable' | 'unknown'
export type MetricConfidence = 'high' | 'medium' | 'low' | 'none'

export interface DimensionDefinition {
  key: RadarDimensionKey
  label: string
  shortLabel: string
  definition: string
  basis: string
}

export const RADAR_DIMENSION_DEFINITIONS: ReadonlyArray<DimensionDefinition> = [
  {
    key: 'initiative',
    label: '交流主动性',
    shortLabel: '主动性',
    definition: '谁更常先开口。统计静默超过 6 小时后，由哪一方发起新一段对话。',
    basis: '对方先开口的对话段数 ÷ 全部对话段数',
  },
  {
    key: 'frequency',
    label: '互动频率与连续性',
    shortLabel: '频率连续',
    definition: '交流是否持续发生。用有消息的天数占观察期的比例表示，不评价聊得多就一定更好。',
    basis: '有消息的天数 ÷ 观察期自然日数',
  },
  {
    key: 'emotion',
    label: '情绪表达',
    shortLabel: '情绪',
    definition: '聊天中情绪词、语气词、表情与强烈标点出现的广度，只表示表达方式，不做情绪诊断。',
    basis: '含情绪信号的消息数 ÷ 文本消息数',
  },
  {
    key: 'care',
    label: '关心与回应',
    shortLabel: '关心回应',
    definition: '一方发出消息后，另一方是否在 24 小时内接续回应。衡量回应节奏，不衡量感情深浅。',
    basis: '24 小时内获得回应的发言轮次 ÷ 可回应的发言轮次',
  },
  {
    key: 'conflict',
    label: '冲突与修复',
    shortLabel: '冲突修复',
    definition: '冲突、分歧表达在聊天中出现的广度；同时单独统计修复表达。强度不是关系好坏评分。',
    basis: '含冲突信号的消息数 ÷ 文本消息数',
  },
  {
    key: 'needs',
    label: '需求表达',
    shortLabel: '需求',
    definition:
      '明确表达陪伴、理解、支持、见面等需求的广度。只统计说出口的需求，不推测未表达的部分。',
    basis: '含需求信号的消息数 ÷ 文本消息数',
  },
]

export interface RadarWindow {
  from: number | null
  to: number | null
  textMessages: number
  label: string
  /** 窗口由前端按消息分布推算，而非报告原始范围。 */
  derived: boolean
}

export interface DimensionMetric extends DimensionDefinition {
  value: number | null
  direction: MetricDirection
  confidence: MetricConfidence
  explanation: string
  /** 计算口径的本次实际数字，例如「14/21 段对话」。 */
  detail: string
  evidence: SignalEvidence[]
  sample: { textMessages: number; spanDays: number }
}

export interface RadarComparison {
  baseline: DimensionMetric[]
  current: DimensionMetric[]
  baselineWindow: RadarWindow
  currentWindow: RadarWindow
}

function confidenceOf(textMessages: number): MetricConfidence {
  if (textMessages >= 120) return 'high'
  if (textMessages >= 40) return 'medium'
  if (textMessages >= 12) return 'low'
  return 'none'
}

function latestCompletedStage(stages: ArchiveStageRecord[]): ArchiveStageRecord | null {
  const completed = stages.filter((stage) => stage.status === 'completed')
  return completed.length > 0 ? (completed[completed.length - 1] ?? null) : null
}

function parseTime(value: string | null): number | null {
  if (!value) return null
  const time = new Date(value).getTime()
  return Number.isNaN(time) ? null : time
}

export function sliceMessagesWindow(
  messages: AnalysisSourceMessage[],
  from: number | null,
  to: number | null,
): AnalysisSourceMessage[] {
  return messages.filter((message) => {
    if (typeof message.timestamp !== 'number') return false
    if (from !== null && message.timestamp < from) return false
    if (to !== null && message.timestamp > to) return false
    return true
  })
}

function emptyMetric(
  definition: DimensionDefinition,
  sample: { textMessages: number; spanDays: number },
  reason: string,
): DimensionMetric {
  return {
    ...definition,
    value: null,
    direction: 'unknown',
    confidence: 'none',
    explanation: reason,
    detail: '样本不足，未计算',
    evidence: [],
    sample,
  }
}

/** 计算单个时间窗口内的六维指标。 */
export function computeDimensionMetrics(messages: AnalysisSourceMessage[]): DimensionMetric[] {
  const text = messages.filter(isTextMessage)
  const timed = timestamped(text)
  const timestamps = timed
    .map((message) => message.timestamp)
    .filter((value): value is number => typeof value === 'number')
  const firstAt = timestamps[0]
  const lastAt = timestamps.at(-1)
  // Both sides of the ratio count local calendar days. UTC arithmetic on the day
  // labels avoids off-by-one results across midnight and daylight saving changes.
  const spanDays =
    firstAt === undefined || lastAt === undefined
      ? 0
      : (Date.parse(`${dayKey(lastAt)}T00:00:00Z`) - Date.parse(`${dayKey(firstAt)}T00:00:00Z`)) /
          DAY_MS +
        1
  const sample = { textMessages: text.length, spanDays }
  const confidence = confidenceOf(text.length)

  // 1. 交流主动性：静默 6 小时视为新对话段。
  const episodes: Array<{ first: AnalysisSourceMessage; lastAt: number }> = []
  for (const message of timed) {
    const timestamp = message.timestamp ?? 0
    const current = episodes[episodes.length - 1]
    if (!current || timestamp - current.lastAt >= 6 * 3_600_000) {
      episodes.push({ first: message, lastAt: timestamp })
    } else {
      current.lastAt = timestamp
    }
  }
  const otherInitiated = episodes.filter((episode) => !episode.first.senderIsSelf)
  const initiativeValue =
    episodes.length >= 3 && text.length >= 12 ? share(otherInitiated.length, episodes.length) : null

  // 2. 互动频率与连续性：有消息天数 / 观察天数。
  const activeDays = new Set(timestamps.map(dayKey)).size
  const frequencyValue = spanDays >= 2 && text.length >= 10 ? share(activeDays, spanDays) : null
  const busiestDayCounts = new Map<string, number>()
  const busiestDayMessages = new Map<string, AnalysisSourceMessage[]>()
  for (const message of timed) {
    if (typeof message.timestamp !== 'number') continue
    const key = dayKey(message.timestamp)
    busiestDayCounts.set(key, (busiestDayCounts.get(key) ?? 0) + 1)
    const list = busiestDayMessages.get(key) ?? []
    list.push(message)
    busiestDayMessages.set(key, list)
  }
  const busiestDay = [...busiestDayCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

  // 3. 情绪表达。
  const emotionMessages = text.filter((message) => emotionPattern.test(message.text))
  const emotionValue = text.length >= 10 ? share(emotionMessages.length, text.length) : null

  // 4. 关心与回应：发言轮次在 24 小时内获得另一方的接续回应。
  let opportunities = 0
  let responded = 0
  const replyEvidence: AnalysisSourceMessage[] = []
  for (let index = 0; index < timed.length; index += 1) {
    const message = timed[index]
    const next = timed[index + 1]
    if (!message || typeof message.timestamp !== 'number') continue
    const runEnds = !next || next.senderIsSelf !== message.senderIsSelf
    if (!runEnds) continue
    opportunities += 1
    if (
      next &&
      next.senderIsSelf !== message.senderIsSelf &&
      typeof next.timestamp === 'number' &&
      next.timestamp - message.timestamp <= DAY_MS
    ) {
      responded += 1
      replyEvidence.push(next)
    }
  }
  const careValue = opportunities >= 5 ? share(responded, opportunities) : null

  // 5. 冲突与修复。
  const conflictMessages = text.filter((message) => conflictPattern.test(message.text))
  const repairCount = text.filter((message) => repairPattern.test(message.text)).length
  const conflictValue = text.length >= 10 ? share(conflictMessages.length, text.length) : null

  // 6. 需求表达。
  const needMessages = text.filter((message) => needPattern.test(message.text))
  const needsValue = text.length >= 10 ? share(needMessages.length, text.length) : null

  const definitions = new Map(RADAR_DIMENSION_DEFINITIONS.map((item) => [item.key, item]))
  const definitionOf = (key: RadarDimensionKey): DimensionDefinition => {
    const found = definitions.get(key)
    if (!found) throw new Error(`缺少维度定义：${key}`)
    return found
  }

  const metrics: DimensionMetric[] = [
    initiativeValue === null
      ? emptyMetric(definitionOf('initiative'), sample, '对话段数或文本消息不足，暂不计算主动性。')
      : {
          ...definitionOf('initiative'),
          value: initiativeValue,
          direction: 'unknown',
          confidence,
          explanation: `${episodes.length} 段对话中，对方先开口 ${otherInitiated.length} 段。`,
          detail: `${otherInitiated.length}/${episodes.length} 段对话由对方发起`,
          evidence: otherInitiated.slice(-3).map((episode) => toSignalEvidence(episode.first)),
          sample,
        },
    frequencyValue === null
      ? emptyMetric(definitionOf('frequency'), sample, '观察期不足 2 天或消息太少，暂不计算频率。')
      : {
          ...definitionOf('frequency'),
          value: frequencyValue,
          direction: 'unknown',
          confidence,
          explanation: `${spanDays} 天中有 ${activeDays} 天出现消息。`,
          detail: `${activeDays}/${spanDays} 天有消息`,
          evidence: (busiestDay ? (busiestDayMessages.get(busiestDay) ?? []) : [])
            .slice(0, 2)
            .map(toSignalEvidence),
          sample,
        },
    emotionValue === null
      ? emptyMetric(definitionOf('emotion'), sample, '文本消息不足，暂不计算情绪表达。')
      : {
          ...definitionOf('emotion'),
          value: emotionValue,
          direction: 'unknown',
          confidence,
          explanation:
            emotionMessages.length > 0
              ? `${emotionMessages.length} 条消息含情绪词、语气或表情。`
              : '本期没有检测到明显的情绪表达信号。',
          detail: `${emotionMessages.length}/${text.length} 条文本消息含情绪信号`,
          evidence: emotionMessages.slice(-3).map(toSignalEvidence),
          sample,
        },
    careValue === null
      ? emptyMetric(definitionOf('care'), sample, '可观察的发言轮次不足，暂不计算回应率。')
      : {
          ...definitionOf('care'),
          value: careValue,
          direction: 'unknown',
          confidence,
          explanation: `${opportunities} 次发言中，有 ${responded} 次在 24 小时内得到接续回应。`,
          detail: `${responded}/${opportunities} 次发言在 24 小时内获得回应`,
          evidence: replyEvidence.slice(-3).map(toSignalEvidence),
          sample,
        },
    conflictValue === null
      ? emptyMetric(definitionOf('conflict'), sample, '文本消息不足，暂不计算冲突表达。')
      : {
          ...definitionOf('conflict'),
          value: conflictValue,
          direction: 'unknown',
          confidence,
          explanation:
            conflictMessages.length > 0
              ? `${conflictMessages.length} 条消息含冲突或分歧信号，其中 ${repairCount} 条含修复表达。`
              : '本期没有检测到冲突表达；这不代表关系更好或更差。',
          detail: `${conflictMessages.length}/${text.length} 条含冲突信号 · 修复表达 ${repairCount} 条`,
          evidence: conflictMessages.slice(-3).map(toSignalEvidence),
          sample,
        },
    needsValue === null
      ? emptyMetric(definitionOf('needs'), sample, '文本消息不足，暂不计算需求表达。')
      : {
          ...definitionOf('needs'),
          value: needsValue,
          direction: 'unknown',
          confidence,
          explanation:
            needMessages.length > 0
              ? `${needMessages.length} 条消息直接表达了陪伴、理解或支持等需求。`
              : '本期没有检测到直接说出口的需求表达。',
          detail: `${needMessages.length}/${text.length} 条文本消息含需求信号`,
          evidence: needMessages.slice(-3).map(toSignalEvidence),
          sample,
        },
  ]
  return metrics
}

export function directionOf(current: number | null, baseline: number | null): MetricDirection {
  if (current === null || baseline === null) return 'unknown'
  const delta = current - baseline
  if (Math.abs(delta) < 6) return 'stable'
  return delta > 0 ? 'up' : 'down'
}

export const directionLabels: Record<MetricDirection, string> = {
  up: '较基线增加',
  down: '较基线减少',
  stable: '较基线基本稳定',
  unknown: '无法比较',
}

export const metricConfidenceLabels: Record<MetricConfidence, string> = {
  high: '证据较充分',
  medium: '证据一般',
  low: '证据有限',
  none: '证据不足',
}

function relativeExplanation(current: DimensionMetric, baseline: DimensionMetric): string {
  if (current.value === null || baseline.value === null) {
    return '基线或当前阶段的样本不足，无法比较变化方向。'
  }
  const delta = current.value - baseline.value
  if (Math.abs(delta) < 6) return `与基线基本持平（${Math.abs(delta)} 个百分点内）。`
  return `较基线${delta > 0 ? '增加' : '减少'} ${Math.abs(delta)} 个百分点；${current.detail}`
}

const FALLBACK_WINDOW_NOTE = '初始报告没有保存精确消息范围，基线按最早一段消息推算。'

export function currentMessagesCount(
  messages: AnalysisSourceMessage[],
  from: number | null,
  to: number | null,
): number {
  return sliceMessagesWindow(messages, from, to).filter(isTextMessage).length
}

export interface BaselineWindowRange {
  from: number | null
  to: number | null
  derived: boolean
}

/**
 * 初始基线的消息窗口：优先使用报告保存的 firstAt/lastAt；
 * 报告没有保存精确范围时按最早约 30% 的消息推算，并标记为 derived。
 */
export function resolveBaselineWindow(
  messages: AnalysisSourceMessage[],
  baseline: ArchiveBaseline,
): BaselineWindowRange {
  const timed = timestamped(messages)
  const firstAt = timed[0]?.timestamp ?? null
  const lastAt = timed[timed.length - 1]?.timestamp ?? null

  let from = baseline.firstAt
  let to = baseline.lastAt
  let derived = false
  if (from === null) {
    from = firstAt
    derived = true
  }
  if (to === null) {
    const index = Math.max(0, Math.floor(timed.length * 0.3) - 1)
    to = timed[index]?.timestamp ?? lastAt
    derived = true
  }
  return { from, to, derived }
}

/**
 * 生成「初始基线」与「当前阶段」两层六维数据。
 * 基线窗口优先使用报告保存的 firstAt/lastAt；当前窗口优先使用最近完成阶段的范围。
 */
export function buildRadarComparison(
  messages: AnalysisSourceMessage[],
  baseline: ArchiveBaseline,
  stages: ArchiveStageRecord[],
): RadarComparison {
  const baselineWindow = resolveBaselineWindow(messages, baseline)
  const baselineFrom = baselineWindow.from
  const baselineTo = baselineWindow.to
  const derived = baselineWindow.derived
  const baselineMessages = sliceMessagesWindow(messages, baselineFrom, baselineTo)

  const stage = latestCompletedStage(stages)
  const stageFrom = stage ? parseTime(stage.rangeStart) : null
  const stageTo = stage ? parseTime(stage.rangeEnd) : null
  let currentFrom: number | null = null
  let currentTo: number | null = null
  let currentLabel = '当前阶段'
  let currentDerived = false
  if (stageFrom !== null || stageTo !== null) {
    currentFrom = stageFrom
    currentTo = stageTo
    currentLabel = `阶段 ${stage?.stageIndex}（已分析新增消息）`
    // 阶段样本过少时，六维指标会全部证据不足；回退到基线后的累计消息，避免雷达图只剩基线。
    if (currentMessagesCount(messages, currentFrom, currentTo) < 12) {
      currentFrom = baselineTo !== null ? baselineTo + 1 : null
      currentTo = null
      currentLabel = `阶段 ${stage?.stageIndex} 样本不足，展示基线后累计消息`
      currentDerived = true
    }
    if (currentMessagesCount(messages, currentFrom, currentTo) < 12) {
      currentFrom = null
      currentTo = null
      currentLabel = '全部消息（最近阶段样本不足）'
      currentDerived = true
    }
  } else if (baselineTo !== null) {
    currentFrom = baselineTo + 1
    currentLabel = '基线之后的新增消息'
    currentDerived = true
  } else {
    currentFrom = null
    currentTo = null
    currentLabel = '全部消息'
    currentDerived = true
  }
  const currentMessages = sliceMessagesWindow(messages, currentFrom, currentTo)

  const baselineMetrics = computeDimensionMetrics(baselineMessages)
  const currentMetrics = computeDimensionMetrics(currentMessages)
  const baselineByKey = new Map(baselineMetrics.map((item) => [item.key, item]))
  const current = currentMetrics.map((metric) => {
    const base = baselineByKey.get(metric.key)
    return {
      ...metric,
      direction: directionOf(metric.value, base?.value ?? null),
      explanation: base ? relativeExplanation(metric, base) : metric.explanation,
    }
  })

  return {
    baseline: baselineMetrics,
    current,
    baselineWindow: {
      from: baselineFrom,
      to: baselineTo,
      textMessages: baselineMessages.filter(isTextMessage).length,
      label: derived ? `初始基线（按最早消息推算）` : `初始基线（报告范围）`,
      derived,
    },
    currentWindow: {
      from: currentFrom,
      to: currentTo,
      textMessages: currentMessages.filter(isTextMessage).length,
      label: currentLabel,
      derived: currentDerived,
    },
  }
}

export { FALLBACK_WINDOW_NOTE }
