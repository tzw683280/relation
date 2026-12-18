import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import {
  computeDimensionMetrics,
  directionOf,
  RADAR_DIMENSION_DEFINITIONS,
  resolveBaselineWindow,
  sliceMessagesWindow,
  type DimensionMetric,
  type MetricConfidence,
} from '@/features/archive/metrics'
import { isTextMessage, timestamped, toSignalEvidence } from '@/features/archive/signals'
import type { ArchiveBaseline, ArchiveStageRecord } from '@/features/archive/types'
import {
  computeStyleComparison,
  STYLE_DIMENSION_DEFINITIONS,
  type StyleComparison,
  type StyleDimensionMetric,
  type StyleSide,
  type StyleSideMetrics,
} from '@/features/style/compare'

/**
 * 关系与表达风格的历史快照。
 *
 * - 关系快照：某次分析窗口内的六维互动状态，保存到基线与阶段记录现有的 JSONB 字段中；
 * - 风格快照：同一时期双方各自的六维表达风格，按发送者严格分开。
 *
 * 快照只存指标结果、样本量、证据消息 ID 与元数据，不存消息正文；
 * 旧数据没有快照时按消息回溯计算并明确标注，不把回溯结果伪装成当时保存的快照。
 */

/** 指标定义版本：口径变化时必须提升版本号，旧快照不再与新快照直接比较。 */
export const METRIC_VERSION = 1

export interface SnapshotWindow {
  from: number | null
  to: number | null
  textMessages: number
  label: string
  derived: boolean
}

export interface SnapshotDimension {
  key: string
  value: number | null
  /** 该维度的有效分母（文本消息数 / 对话段数 / 回应轮次）。 */
  sample: number
  confidence: MetricConfidence
  detail: string
  evidenceIds: string[]
}

export interface RelationSnapshot {
  kind: 'relation'
  metricVersion: number
  generatedAt: string
  window: SnapshotWindow
  dimensions: SnapshotDimension[]
}

export interface StyleSnapshotSide {
  side: StyleSide
  textMessages: number
  confidence: MetricConfidence
  dimensions: SnapshotDimension[]
}

export interface StyleSnapshot {
  kind: 'style'
  metricVersion: number
  generatedAt: string
  contactId: string
  /** 关联的阶段 ID；基线快照为 null。 */
  stageId: string | null
  window: SnapshotWindow
  self: StyleSnapshotSide
  contact: StyleSnapshotSide
}

export interface RelationHistoryPoint {
  id: string
  label: string
  at: number | null
  source: 'saved' | 'derived' | 'live'
  metricVersion: number
  comparable: boolean
  window: SnapshotWindow
  metrics: DimensionMetric[]
  /** 该时间点已保存的风格快照（仅基线 / 阶段点位可能有）。 */
  styleSnapshot: StyleSnapshot | null
}

export interface StyleHistoryPoint {
  id: string
  label: string
  at: number | null
  source: 'saved' | 'derived' | 'live'
  metricVersion: number
  comparable: boolean
  stageId: string | null
  contactId: string
  comparison: StyleComparison
}

function parseTime(value: string | null): number | null {
  if (!value) return null
  const time = new Date(value).getTime()
  return Number.isNaN(time) ? null : time
}

function messageMap(messages: AnalysisSourceMessage[]): Map<string, AnalysisSourceMessage> {
  return new Map(messages.map((message) => [message.id, message]))
}

function evidenceOf(ids: string[], byId: Map<string, AnalysisSourceMessage>) {
  return ids
    .map((id) => byId.get(id))
    .filter((message): message is AnalysisSourceMessage => message !== undefined)
    .slice(0, 3)
    .map(toSignalEvidence)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSnapshotDimension(value: unknown): value is SnapshotDimension {
  if (!isRecord(value)) return false
  return (
    typeof value.key === 'string' &&
    (value.value === null || typeof value.value === 'number') &&
    typeof value.sample === 'number' &&
    typeof value.confidence === 'string' &&
    typeof value.detail === 'string' &&
    Array.isArray(value.evidenceIds)
  )
}

function isSnapshotWindow(value: unknown): value is SnapshotWindow {
  if (!isRecord(value)) return false
  return (
    typeof value.textMessages === 'number' &&
    typeof value.label === 'string' &&
    typeof value.derived === 'boolean' &&
    (value.from === null || typeof value.from === 'number') &&
    (value.to === null || typeof value.to === 'number')
  )
}

function readDimensions(value: unknown): SnapshotDimension[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  if (!value.every(isSnapshotDimension)) return null
  return value
}

export function readRelationSnapshot(value: unknown): RelationSnapshot | null {
  if (!isRecord(value) || value.kind !== 'relation') return null
  if (typeof value.metricVersion !== 'number' || typeof value.generatedAt !== 'string') return null
  if (!isSnapshotWindow(value.window)) return null
  const dimensions = readDimensions(value.dimensions)
  if (!dimensions) return null
  return {
    kind: 'relation',
    metricVersion: value.metricVersion,
    generatedAt: value.generatedAt,
    window: value.window,
    dimensions,
  }
}

function readStyleSide(value: unknown, side: StyleSide): StyleSnapshotSide | null {
  if (!isRecord(value)) return null
  if (value.side !== side) return null
  if (typeof value.textMessages !== 'number' || typeof value.confidence !== 'string') return null
  const dimensions = readDimensions(value.dimensions)
  if (!dimensions) return null
  return {
    side,
    textMessages: value.textMessages,
    confidence: value.confidence as MetricConfidence,
    dimensions,
  }
}

export function readStyleSnapshot(value: unknown): StyleSnapshot | null {
  if (!isRecord(value) || value.kind !== 'style') return null
  if (
    typeof value.metricVersion !== 'number' ||
    typeof value.generatedAt !== 'string' ||
    typeof value.contactId !== 'string'
  ) {
    return null
  }
  if (!isSnapshotWindow(value.window)) return null
  const self = readStyleSide(value.self, 'self')
  const contact = readStyleSide(value.contact, 'contact')
  if (!self || !contact) return null
  return {
    kind: 'style',
    metricVersion: value.metricVersion,
    generatedAt: value.generatedAt,
    contactId: value.contactId,
    stageId: typeof value.stageId === 'string' ? value.stageId : null,
    window: value.window,
    self,
    contact,
  }
}

function snapshotDimensionOf(metric: {
  key: string
  value: number | null
  sample: number
  confidence: MetricConfidence
  detail: string
  evidence: Array<{ messageId: string }>
}): SnapshotDimension {
  return {
    key: metric.key,
    value: metric.value,
    sample: metric.sample,
    confidence: metric.confidence,
    detail: metric.detail,
    evidenceIds: metric.evidence.map((item) => item.messageId),
  }
}

function snapshotOfRelationMetrics(
  metrics: DimensionMetric[],
  window: SnapshotWindow,
): RelationSnapshot {
  return {
    kind: 'relation',
    metricVersion: METRIC_VERSION,
    generatedAt: new Date().toISOString(),
    window,
    dimensions: metrics.map((metric) =>
      snapshotDimensionOf({
        ...metric,
        sample: metric.sample.textMessages,
      }),
    ),
  }
}

function styleSideSnapshot(side: StyleSideMetrics): StyleSnapshotSide {
  return {
    side: side.side,
    textMessages: side.sample.textMessages,
    confidence: side.confidence,
    dimensions: side.metrics.map((metric) => snapshotDimensionOf(metric)),
  }
}

/** 关系快照：只在给定窗口内计算，窗口来自基线报告范围或一个已完成阶段。 */
export function buildRelationSnapshot(
  messages: AnalysisSourceMessage[],
  window: Omit<SnapshotWindow, 'textMessages'>,
): RelationSnapshot {
  const scoped = sliceMessagesWindow(messages, window.from, window.to)
  const metrics = computeDimensionMetrics(scoped)
  return snapshotOfRelationMetrics(metrics, {
    ...window,
    textMessages: scoped.filter(isTextMessage).length,
  })
}

/** 风格快照：窗口内双方各自统计，严格按 senderIsSelf 区分。 */
export function buildStyleSnapshot(
  messages: AnalysisSourceMessage[],
  options: {
    contactId: string
    stageId: string | null
    window: Omit<SnapshotWindow, 'textMessages'>
  },
): StyleSnapshot {
  const comparison = computeStyleComparison(messages, {
    from: options.window.from,
    to: options.window.to,
    label: options.window.label,
    derived: options.window.derived,
  })
  return {
    kind: 'style',
    metricVersion: METRIC_VERSION,
    generatedAt: new Date().toISOString(),
    contactId: options.contactId,
    stageId: options.stageId,
    window: comparison.window,
    self: styleSideSnapshot(comparison.self),
    contact: styleSideSnapshot(comparison.contact),
  }
}

/** 阶段实际覆盖的消息：优先用 messageIds，缺失时退回阶段时间范围。 */
function messagesOfStage(
  messages: AnalysisSourceMessage[],
  stage: ArchiveStageRecord,
): AnalysisSourceMessage[] {
  if (stage.messageIds.length > 0) {
    const ids = new Set(stage.messageIds)
    const matched = messages.filter((message) => ids.has(message.id))
    if (matched.length > 0) return matched
  }
  return sliceMessagesWindow(messages, parseTime(stage.rangeStart), parseTime(stage.rangeEnd))
}

function stageEndOf(messages: AnalysisSourceMessage[], stage: ArchiveStageRecord): number | null {
  const scoped = messagesOfStage(messages, stage)
  const timestamps = timestamped(scoped)
    .map((message) => message.timestamp)
    .filter((value): value is number => typeof value === 'number')
  if (timestamps.length > 0) return Math.max(...timestamps)
  return parseTime(stage.rangeEnd)
}

export function relationSnapshotOfBaseline(baseline: ArchiveBaseline): RelationSnapshot | null {
  return readRelationSnapshot(baseline.metricSnapshot)
}

export function styleSnapshotOfBaseline(baseline: ArchiveBaseline): StyleSnapshot | null {
  return readStyleSnapshot(baseline.styleSnapshot)
}

export function relationSnapshotOfStage(stage: ArchiveStageRecord): RelationSnapshot | null {
  const summary = stage.changeSummary
  if (!summary) return null
  return readRelationSnapshot((summary as Record<string, unknown>).metricSnapshot)
}

export function styleSnapshotOfStage(stage: ArchiveStageRecord): StyleSnapshot | null {
  const summary = stage.changeSummary
  if (!summary) return null
  return readStyleSnapshot((summary as Record<string, unknown>).styleSnapshot)
}

function relationWindowOfStage(
  messages: AnalysisSourceMessage[],
  stage: ArchiveStageRecord,
): Omit<SnapshotWindow, 'textMessages'> {
  const scoped = messagesOfStage(messages, stage)
  const timestamps = scoped
    .map((message) => message.timestamp)
    .filter((value): value is number => typeof value === 'number')
  const from = timestamps.length > 0 ? Math.min(...timestamps) : parseTime(stage.rangeStart)
  const to = timestamps.length > 0 ? Math.max(...timestamps) : parseTime(stage.rangeEnd)
  return { from, to, label: `阶段 ${stage.stageIndex}（按消息回溯计算）`, derived: true }
}

function toDimensionMetrics(
  dimensions: SnapshotDimension[],
  baselineValues: Map<string, number | null>,
  byId: Map<string, AnalysisSourceMessage>,
): DimensionMetric[] {
  return RADAR_DIMENSION_DEFINITIONS.map((definition) => {
    const saved = dimensions.find((item) => item.key === definition.key)
    if (!saved) {
      return {
        ...definition,
        value: null,
        direction: 'unknown',
        confidence: 'none',
        explanation: '该版本快照没有保存此维度，无法比较。',
        detail: '未保存',
        evidence: [],
        sample: { textMessages: 0, spanDays: 0 },
      }
    }
    const baselineValue = baselineValues.get(definition.key) ?? null
    const direction = directionOf(saved.value, baselineValue)
    return {
      ...definition,
      value: saved.value,
      direction,
      confidence: saved.confidence,
      explanation:
        direction === 'unknown'
          ? saved.detail
          : direction === 'stable'
            ? `与基线基本持平；${saved.detail}`
            : `较基线${direction === 'up' ? '增加' : '减少'}；${saved.detail}`,
      detail: saved.detail,
      evidence: evidenceOf(saved.evidenceIds, byId),
      sample: { textMessages: saved.sample, spanDays: 0 },
    }
  })
}

function styleSideMetricsOf(
  side: StyleSnapshotSide,
  byId: Map<string, AnalysisSourceMessage>,
): StyleSideMetrics {
  const metrics: StyleDimensionMetric[] = STYLE_DIMENSION_DEFINITIONS.map((definition) => {
    const saved = side.dimensions.find((item) => item.key === definition.key)
    if (!saved) {
      return {
        ...definition,
        value: null,
        confidence: 'none',
        explanation: '该版本快照没有保存此维度。',
        detail: '未保存',
        sample: 0,
        evidence: [],
      }
    }
    return {
      ...definition,
      value: saved.value,
      confidence: saved.confidence,
      explanation: saved.detail,
      detail: saved.detail,
      sample: saved.sample,
      evidence: evidenceOf(saved.evidenceIds, byId),
    }
  })
  return {
    side: side.side,
    metrics,
    sample: {
      textMessages: side.textMessages,
      spanDays: 0,
      firstAt: null,
      lastAt: null,
    },
    confidence: side.confidence,
  }
}

function styleComparisonOfSnapshot(
  snapshot: StyleSnapshot,
  byId: Map<string, AnalysisSourceMessage>,
): StyleComparison {
  return {
    self: styleSideMetricsOf(snapshot.self, byId),
    contact: styleSideMetricsOf(snapshot.contact, byId),
    window: {
      from: snapshot.window.from,
      to: snapshot.window.to,
      textMessages: snapshot.window.textMessages,
      label: snapshot.window.label,
      derived: snapshot.window.derived,
    },
  }
}

function baselineAtOf(baseline: ArchiveBaseline, messages: AnalysisSourceMessage[]): number | null {
  if (baseline.lastAt !== null) return baseline.lastAt
  const timed = timestamped(messages)
  return timed[timed.length - 1]?.timestamp ?? null
}

/**
 * 关系互动变化的历史轨迹：初始基线 + 每个已完成阶段 + 当前最新（实时计算）。
 * 已保存快照优先；旧数据按消息回溯计算并标记 source='derived'。
 */
export function collectRelationHistory(
  messages: AnalysisSourceMessage[],
  baseline: ArchiveBaseline,
  stages: ArchiveStageRecord[],
): RelationHistoryPoint[] {
  const byId = messageMap(messages)
  const savedBaseline = relationSnapshotOfBaseline(baseline)
  const baselineWindow: SnapshotWindow = savedBaseline
    ? savedBaseline.window
    : (() => {
        const range = resolveBaselineWindow(messages, baseline)
        const scoped = sliceMessagesWindow(messages, range.from, range.to)
        return {
          from: range.from,
          to: range.to,
          textMessages: scoped.filter(isTextMessage).length,
          label: range.derived ? '初始基线（按最早消息推算）' : '初始基线（报告范围）',
          derived: range.derived,
        }
      })()
  const baselineSnapshot =
    savedBaseline ??
    buildRelationSnapshot(messages, {
      from: baselineWindow.from,
      to: baselineWindow.to,
      label: baselineWindow.label,
      derived: baselineWindow.derived,
    })

  const baselineValues = new Map(
    baselineSnapshot.dimensions.map((item) => [item.key, item.value] as const),
  )
  const points: RelationHistoryPoint[] = [
    {
      id: 'baseline',
      label: '初始基线',
      at: baselineAtOf(baseline, messages),
      source: savedBaseline ? 'saved' : 'derived',
      metricVersion: baselineSnapshot.metricVersion,
      comparable: baselineSnapshot.metricVersion === METRIC_VERSION,
      window: baselineSnapshot.window,
      metrics: toDimensionMetrics(baselineSnapshot.dimensions, baselineValues, byId),
      styleSnapshot: styleSnapshotOfBaseline(baseline),
    },
  ]

  // baseline 类型阶段与初始基线是同一份记录，不重复作为历史阶段展示。
  const completed = stages
    .filter((stage) => stage.status === 'completed' && stage.kind !== 'baseline')
    .sort((a, b) => a.stageIndex - b.stageIndex)

  for (const stage of completed) {
    const saved = relationSnapshotOfStage(stage)
    const snapshot =
      saved ?? buildRelationSnapshot(messages, relationWindowOfStage(messages, stage))
    points.push({
      id: stage.id,
      label: `阶段 ${stage.stageIndex}`,
      at: stageEndOf(messages, stage),
      source: saved ? 'saved' : 'derived',
      metricVersion: snapshot.metricVersion,
      comparable: snapshot.metricVersion === METRIC_VERSION,
      window: snapshot.window,
      metrics: toDimensionMetrics(snapshot.dimensions, baselineValues, byId),
      styleSnapshot: styleSnapshotOfStage(stage),
    })
  }

  const lastTo = points[points.length - 1]?.window.to ?? null
  const liveFrom = lastTo !== null ? lastTo + 1 : null
  const liveMessages = sliceMessagesWindow(messages, liveFrom, null)
  if (liveMessages.filter(isTextMessage).length > 0) {
    const liveTimed = timestamped(liveMessages)
    const liveSnapshot = buildRelationSnapshot(messages, {
      from: liveFrom,
      to: null,
      label: '当前最新（实时计算）',
      derived: true,
    })
    points.push({
      id: 'live',
      label: '当前最新（实时计算）',
      at: liveTimed[liveTimed.length - 1]?.timestamp ?? null,
      source: 'live',
      metricVersion: liveSnapshot.metricVersion,
      comparable: true,
      window: liveSnapshot.window,
      metrics: toDimensionMetrics(liveSnapshot.dimensions, baselineValues, byId),
      styleSnapshot: null,
    })
  }

  return points
}

/**
 * 双方表达风格的历史：基线风格快照 + 各阶段累计风格快照 + 当前累计。
 * 阶段风格用「从最早消息到该阶段结束」的累计窗口，才能比较同一指标的长期变化。
 */
export function collectStyleHistory(
  messages: AnalysisSourceMessage[],
  baseline: ArchiveBaseline,
  stages: ArchiveStageRecord[],
  contactId: string,
): StyleHistoryPoint[] {
  const byId = messageMap(messages)
  const savedBaseline = styleSnapshotOfBaseline(baseline)
  const baselineWindow = savedBaseline?.window ?? {
    from: null,
    to: baselineAtOf(baseline, messages),
    label: '初始基线时段',
    derived: true,
    textMessages: 0,
  }
  const baselineComparison =
    savedBaseline !== null
      ? styleComparisonOfSnapshot(savedBaseline, byId)
      : computeStyleComparison(messages, {
          from: baselineWindow.from,
          to: baselineWindow.to,
          label: baselineWindow.label,
          derived: baselineWindow.derived,
        })

  const points: StyleHistoryPoint[] = [
    {
      id: 'style-baseline',
      label: '初始基线',
      at: baselineWindow.to,
      source: savedBaseline ? 'saved' : 'derived',
      metricVersion: savedBaseline?.metricVersion ?? METRIC_VERSION,
      comparable: (savedBaseline?.metricVersion ?? METRIC_VERSION) === METRIC_VERSION,
      stageId: null,
      contactId,
      comparison: baselineComparison,
    },
  ]

  // baseline 类型阶段与初始基线是同一份记录，不重复作为历史阶段展示。
  const completed = stages
    .filter((stage) => stage.status === 'completed' && stage.kind !== 'baseline')
    .sort((a, b) => a.stageIndex - b.stageIndex)

  for (const stage of completed) {
    const saved = styleSnapshotOfStage(stage)
    const end = stageEndOf(messages, stage)
    const comparison =
      saved !== null
        ? styleComparisonOfSnapshot(saved, byId)
        : computeStyleComparison(messages, {
            from: null,
            to: end,
            label: `阶段 ${stage.stageIndex}（截至阶段结束，按消息回溯计算）`,
            derived: true,
          })
    points.push({
      id: `style-${stage.id}`,
      label: `阶段 ${stage.stageIndex}`,
      at: end,
      source: saved ? 'saved' : 'derived',
      metricVersion: saved?.metricVersion ?? METRIC_VERSION,
      comparable: (saved?.metricVersion ?? METRIC_VERSION) === METRIC_VERSION,
      stageId: stage.id,
      contactId,
      comparison,
    })
  }

  const allTimed = timestamped(messages)
  points.push({
    id: 'style-live',
    label: '当前累计（实时计算）',
    at: allTimed[allTimed.length - 1]?.timestamp ?? null,
    source: 'live',
    metricVersion: METRIC_VERSION,
    comparable: true,
    stageId: null,
    contactId,
    comparison: computeStyleComparison(messages, { label: '当前累计（实时计算）', derived: true }),
  })

  return points
}
