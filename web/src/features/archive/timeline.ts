import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import type { ArchiveBaseline, ArchiveStageRecord } from '@/features/archive/types'
import {
  conflictPattern,
  DAY_MS,
  dayKey,
  emotionPattern,
  isTextMessage,
  lifeTopicPattern,
  needPattern,
  repairPattern,
  timestamped,
  toSignalEvidence,
  WEEK_MS,
  type SignalEvidence,
} from '@/features/archive/signals'

/**
 * 关系事件与变化时间线。
 * 先使用阶段报告里已保存的模型事件，再用固定规则从真实消息中补充中等程度的事件；
 * 规则事件全部可回查原始消息，不生成虚构内容，也不要求必须存在重大转折。
 */

export type TimelineEventType =
  | 'development'
  | 'interaction'
  | 'emotion'
  | 'need'
  | 'conflict'
  | 'turning'

export type TimelineImpact = 'positive' | 'negative' | 'neutral'
export type TimelineSource = 'rule' | 'stage' | 'baseline'
export type TimelineConfidence = 'high' | 'medium' | 'low'

export interface TimelineEvent {
  id: string
  type: TimelineEventType
  title: string
  at: number | null
  rangeEnd: number | null
  timeLabel: string
  summary: string
  evidence: SignalEvidence[]
  evidenceIds: string[]
  confidence: TimelineConfidence
  impact: TimelineImpact
  /** 是否为重要转折；中等事件为 false。 */
  important: boolean
  /** 有证据时说明前后互动差异。 */
  changeNote: string
  source: TimelineSource
  stageId?: string
  stageIndex?: number
  reportId?: string | null
}

export const timelineTypeLabels: Record<TimelineEventType, string> = {
  development: '关系发展',
  interaction: '互动变化',
  emotion: '情绪事件',
  need: '需求表达',
  conflict: '冲突与修复',
  turning: '关系转折',
}

export const timelineImpactLabels: Record<TimelineImpact, string> = {
  positive: '积极',
  negative: '消极',
  neutral: '中性',
}

export function inferEventType(text: string): TimelineEventType {
  if (/冲突|争|吵|误会|冷战|不满|抱怨/.test(text)) return 'conflict'
  if (/需求|陪伴|理解|支持|想念|关心/.test(text)) return 'need'
  if (/情绪|开心|难过|生气|低落|焦虑|委屈/.test(text)) return 'emotion'
  if (/频率|联系|回应|聊天|交流|互动|主动/.test(text)) return 'interaction'
  if (/开始|第一次|发展|亲近|分享|熟悉/.test(text)) return 'development'
  return 'turning'
}

function parseTime(value: string | null): number | null {
  if (!value) return null
  const time = new Date(value).getTime()
  return Number.isNaN(time) ? null : time
}

function formatDay(timestamp: number | null): string {
  if (timestamp === null) return '时间未知'
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function formatRange(start: number, end: number): string {
  if (dayKey(start) === dayKey(end)) return formatDay(start)
  return `${formatDay(start)} 至 ${formatDay(end)}`
}

function confidenceOf(count: number): TimelineConfidence {
  if (count >= 6) return 'high'
  if (count >= 3) return 'medium'
  return 'low'
}

interface WeekBucket {
  index: number
  start: number
  end: number
  messages: AnalysisSourceMessage[]
  activeDays: number
  emotion: AnalysisSourceMessage[]
  conflict: AnalysisSourceMessage[]
  repair: AnalysisSourceMessage[]
  needs: AnalysisSourceMessage[]
  life: AnalysisSourceMessage[]
}

function buildWeeks(messages: AnalysisSourceMessage[]): WeekBucket[] {
  if (messages.length === 0) return []
  const first = messages[0]?.timestamp
  if (typeof first !== 'number') return []
  const buckets = new Map<number, WeekBucket>()
  for (const message of messages) {
    if (typeof message.timestamp !== 'number') continue
    const index = Math.floor((message.timestamp - first) / WEEK_MS)
    const start = first + index * WEEK_MS
    const bucket =
      buckets.get(index) ??
      ({
        index,
        start,
        end: start + WEEK_MS - 1,
        messages: [],
        activeDays: 0,
        emotion: [],
        conflict: [],
        repair: [],
        needs: [],
        life: [],
      } satisfies WeekBucket)
    bucket.messages.push(message)
    if (emotionPattern.test(message.text)) bucket.emotion.push(message)
    if (conflictPattern.test(message.text)) bucket.conflict.push(message)
    if (repairPattern.test(message.text)) bucket.repair.push(message)
    if (needPattern.test(message.text)) bucket.needs.push(message)
    if (lifeTopicPattern.test(message.text)) bucket.life.push(message)
    buckets.set(index, bucket)
  }
  for (const bucket of buckets.values()) {
    bucket.activeDays = new Set(
      bucket.messages
        .map((message) => message.timestamp)
        .filter((value): value is number => typeof value === 'number')
        .map(dayKey),
    ).size
  }
  return [...buckets.values()].sort((a, b) => a.index - b.index)
}

function evidenceOf(messages: AnalysisSourceMessage[], limit = 5): SignalEvidence[] {
  const seen = new Set<string>()
  const result: SignalEvidence[] = []
  for (const message of messages) {
    if (seen.has(message.id)) continue
    seen.add(message.id)
    result.push(toSignalEvidence(message))
    if (result.length >= limit) break
  }
  return result
}

function makeEvent(input: Omit<TimelineEvent, 'evidenceIds' | 'id'> & { id?: string }): TimelineEvent {
  return {
    ...input,
    id: input.id ?? `${input.source}-${input.type}-${input.at ?? 'na'}-${input.title}`,
    evidenceIds: input.evidence.map((item) => item.messageId),
  }
}

/** 阶段报告事件：沿用模型已保存的类型/影响/证据，缺失字段按文本推断。 */
function stageEvents(stages: ArchiveStageRecord[], messages: AnalysisSourceMessage[]): TimelineEvent[] {
  const byId = new Map(messages.map((message) => [message.id, message]))
  const result: TimelineEvent[] = []
  for (const stage of stages) {
    if (stage.status !== 'completed') continue
    const events = stage.changeSummary?.events ?? []
    for (const [index, event] of events.entries()) {
      const evidence = event.evidenceIds
        .map((id) => byId.get(id))
        .filter((message): message is AnalysisSourceMessage => Boolean(message))
        .map(toSignalEvidence)
      const at =
        event.at ??
        parseTime(stage.rangeEnd) ??
        parseTime(stage.rangeStart) ??
        evidence[0]?.timestamp ??
        null
      const type = event.type ?? inferEventType(`${event.title} ${event.summary}`)
      const impact =
        event.impact ??
        (type === 'conflict' ? 'negative' : type === 'development' ? 'positive' : 'neutral')
      result.push(
        makeEvent({
          id: `stage-${stage.id}-${index}`,
          type,
          title: event.title,
          at,
          rangeEnd: event.rangeEnd ?? null,
          timeLabel: at === null ? '时间未标注' : formatDay(at),
          summary: event.summary,
          evidence,
          confidence: event.confidence,
          impact,
          important:
            event.important ?? (stage.changeLevel === 'significant' && event.confidence === 'high'),
          changeNote: '',
          source: 'stage',
          stageId: stage.id,
          stageIndex: stage.stageIndex,
          reportId: stage.reportId,
        }),
      )
    }
  }
  return result
}

function baselineEvents(baseline: ArchiveBaseline): TimelineEvent[] {
  return baseline.events.slice(0, 6).map((event, index) =>
    makeEvent({
      id: `baseline-${index}`,
      type: inferEventType(`${event.title} ${event.summary}`),
      title: event.title,
      at: null,
      rangeEnd: null,
      timeLabel: event.time || '时间未标注',
      summary: event.summary.slice(0, 160),
      evidence: [],
      confidence: 'low',
      impact: 'neutral',
      important: false,
      changeNote: '来自初始分析报告，未随报告保存逐条消息 ID。',
      source: 'baseline',
    }),
  )
}

/** 规则事件：中等程度也允许记录，但必须聚合且带真实消息证据。 */
function ruleEvents(messages: AnalysisSourceMessage[]): TimelineEvent[] {
  const weeks = buildWeeks(messages)
  if (weeks.length === 0) return []
  const result: TimelineEvent[] = []
  let developmentMarked = false
  let lifeMarked = false
  let lastInteractionWeek = -10
  let emotionCount = 0
  let needsCount = 0
  let conflictCount = 0
  let turningCount = 0

  for (const [index, week] of weeks.entries()) {
    const total = week.messages.length

    if (!developmentMarked && week.activeDays >= 4 && total >= 40) {
      developmentMarked = true
      result.push(
        makeEvent({
          type: 'development',
          title: '开始持续、稳定的交流',
          at: week.start,
          rangeEnd: week.end,
          timeLabel: formatRange(week.start, week.end),
          summary: `这一周有 ${week.activeDays} 天出现消息，共 ${total} 条，交流开始形成连续节奏。`,
          evidence: evidenceOf(week.messages),
          confidence: confidenceOf(week.activeDays),
          impact: 'positive',
          important: false,
          changeNote: '',
          source: 'rule',
        }),
      )
    }

    if (!lifeMarked && week.life.length >= 6) {
      const earlier = weeks.slice(0, index).reduce((sum, item) => sum + item.life.length, 0)
      if (earlier < 3) {
        lifeMarked = true
        result.push(
          makeEvent({
            type: 'development',
            title: '开始较多分享日常生活',
            at: week.start,
            rangeEnd: week.end,
            timeLabel: formatRange(week.start, week.end),
            summary: `这一周出现 ${week.life.length} 条涉及生活、工作或近况的消息，此前很少出现。`,
            evidence: evidenceOf(week.life),
            confidence: confidenceOf(week.life.length),
            impact: 'positive',
            important: false,
            changeNote: '',
            source: 'rule',
          }),
        )
      }
    }

    if (index >= 2) {
      const previous = weeks.slice(index - 2, index)
      const previousAverage =
        previous.reduce((sum, item) => sum + item.messages.length, 0) / previous.length
      if (previousAverage >= 20 && index - lastInteractionWeek > 1) {
        const ratio = total / previousAverage
        if (ratio >= 1.6 && total - previousAverage >= 15) {
          lastInteractionWeek = index
          result.push(
            makeEvent({
              type: 'interaction',
              title: '交流明显增多',
              at: week.start,
              rangeEnd: week.end,
              timeLabel: formatRange(week.start, week.end),
              summary: `本周消息量较前两周平均增加 ${Math.round((ratio - 1) * 100)}%。`,
              evidence: evidenceOf(week.messages),
              confidence: confidenceOf(total),
              impact: 'positive',
              important: ratio >= 2.2,
              changeNote: `前两周平均每周 ${Math.round(previousAverage)} 条，本周 ${total} 条。`,
              source: 'rule',
            }),
          )
        } else if (ratio <= 0.55 && previousAverage - total >= 15) {
          lastInteractionWeek = index
          result.push(
            makeEvent({
              type: 'interaction',
              title: '交流明显减少',
              at: week.start,
              rangeEnd: week.end,
              timeLabel: formatRange(week.start, week.end),
              summary: `本周消息量较前两周平均减少 ${Math.round((1 - ratio) * 100)}%；原因需要结合上下文判断。`,
              evidence: evidenceOf(week.messages),
              confidence: confidenceOf(total),
              impact: 'neutral',
              important: false,
              changeNote: `前两周平均每周 ${Math.round(previousAverage)} 条，本周 ${total} 条。`,
              source: 'rule',
            }),
          )
        }
      }
    }

    const emotionShare = total > 0 ? week.emotion.length / total : 0
    if (emotionCount < 3 && week.emotion.length >= 8 && emotionShare >= 0.2) {
      emotionCount += 1
      result.push(
        makeEvent({
          type: 'emotion',
          title: '情绪表达集中出现',
          at: week.start,
          rangeEnd: week.end,
          timeLabel: formatRange(week.start, week.end),
          summary: `这一周有 ${week.emotion.length} 条消息带明显情绪信号，占 ${Math.round(emotionShare * 100)}%。`,
          evidence: evidenceOf(week.emotion),
          confidence: confidenceOf(week.emotion.length),
          impact: 'neutral',
          important: false,
          changeNote: '',
          source: 'rule',
        }),
      )
    }

    if (needsCount < 3 && week.needs.length >= 3) {      needsCount += 1
      result.push(
        makeEvent({
          type: 'need',
          title: '出现较集中的需求表达',
          at: week.start,
          rangeEnd: week.end,
          timeLabel: formatRange(week.start, week.end),
          summary: `这一周有 ${week.needs.length} 条消息直接表达陪伴、理解或支持等需求。`,
          evidence: evidenceOf(week.needs),
          confidence: confidenceOf(week.needs.length),
          impact: 'neutral',
          important: false,
          changeNote: '',
          source: 'rule',
        }),
      )
    }

    if (conflictCount < 3 && week.conflict.length >= 3) {
      conflictCount += 1
      const repairNearby =
        week.repair.length > 0 || (weeks[index + 1]?.repair.length ?? 0) > 0
      result.push(
        makeEvent({
          type: 'conflict',
          title: '出现冲突或分歧',
          at: week.start,
          rangeEnd: week.end,
          timeLabel: formatRange(week.start, week.end),
          summary: `这一周有 ${week.conflict.length} 条消息带冲突或分歧信号。`,
          evidence: evidenceOf([...week.conflict, ...week.repair]),
          confidence: confidenceOf(week.conflict.length),
          impact: 'negative',
          important: false,
          changeNote: repairNearby ? '随后或同期出现了修复表达。' : '暂未观察到明显的修复表达。',
          source: 'rule',
        }),
      )
    }
  }

  // 长时间停联后恢复联系。
  const timed = timestamped(messages)
  for (let index = 1; index < timed.length && turningCount < 2; index += 1) {
    const previous = timed[index - 1]
    const current = timed[index]
    if (!previous || !current) continue
    const previousAt = previous.timestamp
    const currentAt = current.timestamp
    if (typeof previousAt !== 'number' || typeof currentAt !== 'number') continue
    const gapDays = Math.floor((currentAt - previousAt) / DAY_MS)
    if (gapDays < 30) continue
    const resumed = timed.filter(
      (message) =>
        typeof message.timestamp === 'number' &&
        message.timestamp >= currentAt &&
        message.timestamp <= currentAt + WEEK_MS,
    ).length
    turningCount += 1
    result.push(
      makeEvent({
        type: 'turning',
        title: '长时间停联后重新联系',
        at: currentAt,
        rangeEnd: null,
        timeLabel: formatDay(currentAt),
        summary: `与上一段消息相隔 ${gapDays} 天后重新出现交流。`,
        evidence: evidenceOf([previous, current, ...timed.slice(index + 1, index + 4)]),
        confidence: resumed >= 3 ? 'high' : 'medium',
        impact: 'neutral',
        important: true,
        changeNote: `停联约 ${gapDays} 天；恢复后一周内出现 ${resumed} 条消息。`,
        source: 'rule',
      }),
    )
  }

  return result
}

function isNear(a: number | null, b: number | null, windowMs = WEEK_MS): boolean {
  if (a === null || b === null) return false
  return Math.abs(a - b) <= windowMs
}

/**
 * 合并阶段报告事件、规则事件与初始基线事件。
 * 同一类型、同一周内已有模型事件时，不再重复生成规则事件。
 */
export function buildTimeline(args: {
  messages: AnalysisSourceMessage[]
  stages: ArchiveStageRecord[]
  baseline: ArchiveBaseline
}): TimelineEvent[] {
  const text = args.messages.filter(isTextMessage)
  const fromStage = stageEvents(args.stages, args.messages)
  const fromRules = ruleEvents(text).filter((rule) => {
    return !fromStage.some(
      (stage) => stage.type === rule.type && isNear(stage.at, rule.at),
    )
  })
  const fromBaseline = baselineEvents(args.baseline)

  const merged = [...fromStage, ...fromRules]
  const deduped = new Map<string, TimelineEvent>()
  for (const event of merged) {
    const key = `${event.type}-${event.title}-${event.at ?? 'na'}`
    if (!deduped.has(key)) deduped.set(key, event)
  }
  const events = [...deduped.values()]
  const baselineFiltered = fromBaseline.filter(
    (event) => !events.some((existing) => existing.title === event.title),
  )

  return [...events, ...baselineFiltered]
    .sort((a, b) => {
      if (a.at === null && b.at === null) return 0
      if (a.at === null) return 1
      if (b.at === null) return -1
      return b.at - a.at
    })
    .slice(0, 24)
}
