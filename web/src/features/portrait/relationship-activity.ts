import type { ArchiveStageRecord } from '@/features/archive/types'
import type { ReportSection } from '@/features/analysis/cloud-analysis'
import type { CloudContactOverview, CloudMessage } from '@/features/import/cloud'
import type { CloudReport } from '@/features/reports/cloud'

const dimensions: Record<string, [label: string, branch: string]> = {
  initiative: ['表达主动性', 'communication'],
  frequency: ['沟通频率', 'interaction'],
  emotion: ['情绪交流', 'communication'],
  care: ['关心与回应', 'interaction'],
  conflict: ['冲突与分歧', 'conflicts'],
  needs: ['情感需求', 'needs'],
  expression: ['表达方式', 'communication'],
  interaction: ['互动模式', 'interaction'],
  need: ['情感需求', 'needs'],
  development: ['关系阶段', 'stages'],
  turning: ['关系转折', 'stages'],
}

export interface RelationshipActivity {
  id: string
  title: string
  description: string
  category: string
  direction: '有变化' | '趋于稳定' | '保持稳定' | '关键事件' | '增加' | '减少' | '新出现'
  branch: string
  from: number
  to: number
  phase: string
  basis: string
  reportId: string | null
  evidence: string[]
  conversationId: string | null
  eventWindow?: [from: number, to: number]
}

function time(value: unknown): number {
  return typeof value === 'number'
    ? new Date(value).getTime()
    : typeof value === 'string'
      ? Date.parse(value)
      : NaN
}

function directionOf(
  status: 'changed' | 'stable',
  summary: string,
): RelationshipActivity['direction'] {
  if (status === 'stable') return '保持稳定'
  // Older stage results save direction as prose. Use an explicit leading direction only.
  if (
    /^(?:明显|有所)?(?:增加|增多|上升|提高)[：:，。,\s]|^(?:明显|有所)?(?:增加|增多|上升|提高)$/.test(
      summary,
    )
  )
    return '增加'
  if (
    /^(?:明显|有所)?(?:减少|降低|下降)[：:，。,\s]|^(?:明显|有所)?(?:减少|降低|下降)$/.test(summary)
  )
    return '减少'
  if (/^新出现[：:，。,\s]/.test(summary)) return '新出现'
  if (/^趋于稳定[：:，。,\s]/.test(summary)) return '趋于稳定'
  return '有变化'
}

const messageIdSchema = z.uuid()

function evidenceIds(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.flatMap((id) =>
            typeof id === 'string' && messageIdSchema.safeParse(id).success
              ? [id.toLowerCase()]
              : [],
          ),
        ),
      ]
    : []
}

/** Extract existing observations within their saved analysis scope. No report-to-report inference. */
export function activityCandidates(
  contact: CloudContactOverview,
  reports: CloudReport[],
  stages: ArchiveStageRecord[],
): RelationshipActivity[] {
  const rows: RelationshipActivity[] = []
  const linkedReports = new Set<string>()
  for (const stage of stages) {
    const from = time(stage.rangeStart)
    const to = time(stage.rangeEnd)
    if (
      stage.contactId !== contact.id ||
      stage.status !== 'completed' ||
      stage.kind !== 'incremental' ||
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      from > to ||
      !Array.isArray(stage.messageIds)
    )
      continue
    const stageIds = new Set(stage.messageIds)
    const startIndex = rows.length
    const base = {
      from,
      to,
      phase: `关系档案 · 阶段 ${stage.stageIndex}`,
      reportId: stage.reportId,
      conversationId: null,
    }
    const dimensionsInStage = stage.changeSummary?.dimensions
    if (Array.isArray(dimensionsInStage))
      dimensionsInStage.forEach((item, index) => {
        if (
          !item ||
          (item.status !== 'changed' && item.status !== 'stable') ||
          typeof item.summary !== 'string' ||
          !item.summary.trim()
        )
          return
        const dimension = dimensions[item.key]
        if (!dimension) return
        const evidence = evidenceIds(item.evidenceIds).filter((id) => stageIds.has(id))
        if (!evidence.length) return
        const [category, branch] = dimension
        rows.push({
          ...base,
          id: `${stage.id}:dimension:${index}`,
          title: category,
          category,
          branch,
          direction: directionOf(item.status, item.summary.trim()),
          description: item.summary.trim(),
          basis: '阶段分析观察',
          evidence,
        })
      })
    const events = stage.changeSummary?.events
    if (Array.isArray(events))
      events.forEach((event, index) => {
        if (
          !event ||
          event.confidence === 'low' ||
          typeof event.title !== 'string' ||
          typeof event.summary !== 'string' ||
          !event.title.trim() ||
          !event.summary.trim()
        )
          return
        const evidence = evidenceIds(event.evidenceIds).filter((id) => stageIds.has(id))
        if (!evidence.length) return
        const [category, branch] = dimensions[event.type ?? 'turning'] ?? dimensions.turning!
        const at = time(event.at)
        const end = time(event.rangeEnd)
        const eventFrom = at >= from && at <= to ? at : from
        const eventTo = end >= eventFrom && end <= to ? end : eventFrom === at ? at : to
        rows.push({
          ...base,
          id: `${stage.id}:event:${index}`,
          title: event.title.trim(),
          category,
          branch,
          direction: '关键事件',
          description: event.summary.trim(),
          basis: '阶段分析记录的事件',
          evidence,
          // Keep the phase as the evidence scope; an event may cite surrounding conversation.
          eventWindow: [eventFrom, eventTo],
        })
      })
    if (stage.reportId && rows.length > startIndex) linkedReports.add(stage.reportId)
  }
  for (const report of reports) {
    if (
      report.contactId !== contact.id ||
      report.status !== 'completed' ||
      linkedReports.has(report.id) ||
      (report.conversationId && !contact.conversationIds.includes(report.conversationId))
    )
      continue
    const content = report.content as {
      scope?: { firstAt?: unknown; lastAt?: unknown; contactId?: unknown; conversationId?: unknown }
      sections?: ReportSection[]
    } | null
    const from = time(content?.scope?.firstAt)
    const to = time(content?.scope?.lastAt)
    if (
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      from > to ||
      !Array.isArray(content?.sections) ||
      (content.scope?.contactId && content.scope.contactId !== contact.id) ||
      (content.scope?.conversationId && content.scope.conversationId !== report.conversationId)
    )
      continue
    content.sections.forEach((section, sectionIndex) => {
      if (
        !section ||
        !['turning_points', 'events', 'changes'].includes(section.key) ||
        !Array.isArray(section.claims)
      )
        return
      const isChange = String(section.key) === 'changes'
      section.claims.forEach((claim, index) => {
        if (
          !claim ||
          (claim.judgement !== 'fact' && claim.judgement !== 'inference') ||
          typeof claim.conclusion !== 'string' ||
          !claim.conclusion.trim()
        )
          return
        const evidence = evidenceIds(
          Array.isArray(claim.evidence) ? claim.evidence.map((item) => item?.messageId) : [],
        )
        if (!evidence.length) return
        rows.push({
          id: `${report.id}:${sectionIndex}:${index}`,
          from,
          to,
          title: isChange ? '关系变化' : '关系转折',
          category: '关系阶段',
          branch: 'stages',
          direction: isChange ? '有变化' : '关键事件',
          description: claim.conclusion.trim(),
          phase: report.title,
          reportId: report.id,
          basis: claim.judgement === 'fact' ? '报告记录的事实' : '报告中的推断',
          evidence,
          conversationId: report.conversationId,
        })
      })
    })
  }
  return rows.sort((a, b) => (b.eventWindow?.[1] ?? b.to) - (a.eventWindow?.[1] ?? a.to))
}

export function verifyActivities(
  contact: CloudContactOverview,
  rows: RelationshipActivity[],
  messages: CloudMessage[],
): RelationshipActivity[] {
  const byId = new Map(
    messages
      .filter(
        (message) =>
          message.contactId === contact.id &&
          contact.conversationIds.includes(message.conversationId),
      )
      .map((message) => [message.id, message]),
  )
  const seen = new Set<string>()
  return rows.flatMap((row) => {
    const evidence = row.evidence.filter((id) => {
      const message = byId.get(id)
      if (!message || (row.conversationId && message.conversationId !== row.conversationId))
        return false
      const at = time(message.sentAt)
      return at >= row.from && at <= row.to
    })
    if (evidence.length !== row.evidence.length) return []
    const key = JSON.stringify([row.description, [...evidence].sort()])
    if (seen.has(key)) return []
    seen.add(key)
    const [from, to] = row.eventWindow ?? [row.from, row.to]
    return [{ ...row, evidence, from, to }]
  })
}
import { z } from 'zod'
