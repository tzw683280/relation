import { confirmAction } from '@/components/ui/confirmAction'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'

import type { CloudContactOverview } from '@/features/import/cloud'
import type { AnalysisSourceMessage, CloudReportContent } from '@/features/analysis/cloud-analysis'
import {
  judgementLabels,
  relationRadarAxes,
  toSourceMessage,
  integrateReports,
} from '@/features/analysis/cloud-analysis'
import { radarSeriesOf, restoreReportForDisplay } from '@/features/analysis/report-restore'
import { fetchAllContactMessages } from '@/features/analysis/engine'
import { ChoiceChip } from '@/components/ui/ChoiceChip'
import { OptionGroup } from '@/components/ui/OptionGroup'
import { ModelSelect, ThinkingLevelSelect } from '@/features/analysis/AnalysisUi'
import { resolveSelection, useModelOptions } from '@/features/analysis/models'
import { useThinkingLevel } from '@/features/analysis/thinking-preference'
import { CloudReportView } from '@/features/analysis/CloudReportView'
import { listReports, saveReport, type CloudReport } from '@/features/reports/cloud'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { buildBaseline } from '@/features/archive/baseline'
import { detectChange, buildStageReportContent } from '@/features/archive/analyze'
import { fetchMemoryContext } from '@/features/memory/api'
import { autoUpdateMemories } from '@/features/memory/extract'
import {
  backfillCoverage,
  completeStage,
  linkOrphanReport,
  loadArchive,
  loadCoverage,
  patchStage,
  prepareStage,
  saveBaseline,
} from '@/features/archive/cloud'
import { splitCoverage } from '@/features/archive/coverage'
import { buildRadar, evidenceIdsOfReport } from '@/features/archive/radar'
import {
  directionLabels,
  metricConfidenceLabels,
  RADAR_DIMENSION_DEFINITIONS,
  type RadarDimensionKey,
} from '@/features/archive/metrics'
import {
  buildRelationSnapshot,
  buildStyleSnapshot,
  collectRelationHistory,
} from '@/features/archive/snapshots'
import {
  buildTimeline,
  timelineImpactLabels,
  timelineTypeLabels,
  type TimelineEvent,
  type TimelineEventType,
} from '@/features/archive/timeline'
import { DimensionRadar, type RadarSeries } from '@/features/archive/DimensionRadar'
import {
  changeLevelLabels,
  dimensionStatusLabels,
  type ArchiveBaseline,
  type ArchiveChangeResult,
  type ArchiveOrphanReport,
  type ArchiveRecord,
  type ArchiveStageRecord,
} from '@/features/archive/types'
import { StylePanel } from '@/features/style/StylePanel'
import { FeedbackPanel } from '@/features/feedback/FeedbackPanel'
import { EvidenceDialog } from '@/features/evidence/EvidenceDialog'
import { beginTask } from '@/features/tasks/tasks'
import { routes } from '@/constants/navigation'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge } from '@/components/ui/Badge'
import { Button, linkButtonClass } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { Icon } from '@/components/ui/Icon'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { Tabs, tabPanelProps } from '@/components/ui/Tabs'
import { useToast } from '@/components/ui/Toast'
import { ReportExportDialog } from '@/features/export/ReportExportDialog'
import type { ExportableReport } from '@/features/export/report-export-model'

const levelTone: Record<string, 'success' | 'accent' | 'warn' | 'neutral'> = {
  none: 'neutral',
  minor: 'neutral',
  partial: 'accent',
  significant: 'warn',
}

const compactDirectionLabels = {
  up: '增加',
  down: '减少',
  stable: '稳定',
  unknown: '无法比较',
} as const

type ArchiveTab = 'overview' | 'style' | 'stages' | 'feedback'

const archiveTabs = [
  { value: 'overview' as const, label: '概览' },
  { value: 'style' as const, label: '人物风格' },
  { value: 'stages' as const, label: '阶段与报告' },
  { value: 'feedback' as const, label: '现实反馈' },
]

function isReportContent(value: unknown): value is CloudReportContent {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return record.version === 2 && Array.isArray(record.sections) && typeof record.scope === 'object'
}

function formatTime(value: number | string | null): string {
  if (value === null) return '时间未知'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function judgementTone(judgement: string): 'success' | 'accent' | 'neutral' {
  if (judgement === 'fact') return 'success'
  if (judgement === 'inference') return 'accent'
  return 'neutral'
}

interface MismatchClaim {
  key: string
  title: string
  judgement: string
  detail: string
  evidenceIds: string[]
  source: string
}

interface MismatchView {
  needs: MismatchClaim[]
  expressions: MismatchClaim[]
  suggestions: string[]
}

function parseBaselineLine(line: string): { judgement: string; text: string } {
  const match = line.match(/^(事实|推测|证据不足)[：:]\s*(.*)$/)
  if (!match) return { judgement: 'inference', text: line }
  return {
    judgement:
      match[1] === '事实'
        ? 'fact'
        : match[1] === '证据不足'
          ? 'insufficient_evidence'
          : 'inference',
    text: match[2] ?? '',
  }
}

/** 需求错位只做结构化分组，不复制整份报告；建议来自报告中已保存的沟通建议。 */
function buildMismatchView(
  baseline: ArchiveBaseline,
  stages: ArchiveStageRecord[],
  reports: CloudReport[],
): MismatchView {
  const needs: MismatchClaim[] = []
  const expressions: MismatchClaim[] = []
  const seen = new Set<string>()

  const push = (target: MismatchClaim[], claim: MismatchClaim) => {
    const key = `${claim.judgement}-${claim.detail.trim()}`
    if (seen.has(key) || claim.detail.trim().length === 0) return
    seen.add(key)
    target.push(claim)
  }

  for (const line of baseline.needs) {
    const parsed = parseBaselineLine(line)
    push(needs, {
      key: `baseline-need-${line}`,
      title: '初始基线',
      judgement: parsed.judgement,
      detail: parsed.text,
      evidenceIds: [],
      source: '初始基线',
    })
  }
  for (const line of baseline.mismatches) {
    const parsed = parseBaselineLine(line)
    push(expressions, {
      key: `baseline-mismatch-${line}`,
      title: '初始基线',
      judgement: parsed.judgement,
      detail: parsed.text,
      evidenceIds: [],
      source: '初始基线',
    })
  }

  const suggestions: string[] = []
  for (const stage of [...stages].sort((a, b) => b.stageIndex - a.stageIndex)) {
    if (stage.status !== 'completed') continue
    const report = stage.reportId ? reports.find((item) => item.id === stage.reportId) : undefined
    const content =
      report && isReportContent(report.content)
        ? report.content
        : isReportContent(stage.reportContent)
          ? stage.reportContent
          : null
    if (!content) continue
    for (const section of content.sections) {
      if (section.key === 'needs' || section.key === 'investment') {
        for (const [index, claim] of section.claims.entries()) {
          push(needs, {
            key: `${stage.id}-need-${index}`,
            title: section.title,
            judgement: claim.judgement,
            detail: claim.conclusion,
            evidenceIds: claim.evidence.map((item) => item.messageId),
            source: `阶段 ${stage.stageIndex}`,
          })
        }
      }
      if (section.key === 'communication' || section.key === 'conflicts') {
        for (const [index, claim] of section.claims.entries()) {
          push(expressions, {
            key: `${stage.id}-expression-${index}`,
            title: section.title,
            judgement: claim.judgement,
            detail: claim.conclusion,
            evidenceIds: claim.evidence.map((item) => item.messageId),
            source: `阶段 ${stage.stageIndex}`,
          })
        }
      }
      if (section.key === 'suggestions') {
        for (const claim of section.claims) {
          if (!suggestions.includes(claim.conclusion)) suggestions.push(claim.conclusion)
        }
      }
    }
  }

  return { needs, expressions, suggestions: suggestions.slice(0, 6) }
}

function EvidenceButton({
  ids,
  onClick,
  label,
}: {
  ids: string[]
  onClick: () => void
  label?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="text-[11px] text-accent transition-colors duration-150 hover:underline disabled:text-ink-muted disabled:no-underline"
      disabled={ids.length === 0}
    >
      {ids.length > 0 ? `${label ?? '查看原始证据'}（${ids.length}）` : '暂无可用原始证据'}
    </button>
  )
}

/** 档案归属的联系人身份区：头像只来自该联系人自身数据，不做跨平台或同名匹配。 */
function ContactIdentity({ contact }: { contact: CloudContactOverview }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-line bg-surface px-4 py-3 shadow-card">
      <ContactAvatar
        name={contact.displayName}
        avatarUrl={contact.avatarUrl}
        platform={contact.source}
        size="lg"
        isGroup={contact.kind === 'group'}
        showPlatformBadge
        ring
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-[15px] font-semibold text-ink">{contact.displayName}</span>
          <Badge tone={contact.kind === 'group' ? 'sage' : 'mist'}>
            {contact.kind === 'group' ? '群聊' : '联系人'}
          </Badge>
        </div>
        <span className="truncate text-[12px] text-ink-muted">
          {contact.remark ? `${contact.remark} · ` : ''}
          {contact.messageCount.toLocaleString('zh-CN')} 条消息
          {contact.lastMessageAt ? ` · 最近消息 ${formatTime(contact.lastMessageAt)}` : ''}
          {contact.reportCount > 0 ? ` · ${contact.reportCount} 份报告` : ''}
        </span>
      </div>
    </div>
  )
}

/**
 * 联系人关系档案：概览、变化雷达、时间线、需求错位、人物风格、阶段报告与现实反馈。
 * 所有结论优先复用已保存的基线、阶段与报告，不因为打开页面而调用模型。
 */
export function ArchivePanel({ contact }: { contact: CloudContactOverview }) {
  const token = requireToken()
  const user = useAuthStore((state) => state.user)
  const toast = useToast()
  const { options, selection, setSelection } = useModelOptions()
  const [thinkingLevel, setThinkingLevel] = useThinkingLevel(user?.id)

  const [tab, setTab] = useState<ArchiveTab>('overview')
  const [selectedDimension, setSelectedDimension] = useState<RadarDimensionKey | null>(null)
  const [selectedPointId, setSelectedPointId] = useState<string | null>(null)
  const [timelineFilter, setTimelineFilter] = useState<TimelineEventType | 'all'>('all')
  const [archive, setArchive] = useState<ArchiveRecord | null>(null)
  const [stages, setStages] = useState<ArchiveStageRecord[]>([])
  const [orphanReports, setOrphanReports] = useState<ArchiveOrphanReport[]>([])
  const [reports, setReports] = useState<CloudReport[]>([])
  const [messages, setMessages] = useState<AnalysisSourceMessage[]>([])
  const [coverage, setCoverage] = useState<{ analyzed: string[]; uncertain: string[] }>({
    analyzed: [],
    uncertain: [],
  })
  const [includeUncertain, setIncludeUncertain] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [consent, setConsent] = useState(false)
  const [running, setRunning] = useState(false)
  const [integrateConsent, setIntegrateConsent] = useState(false)
  const [integrating, setIntegrating] = useState(false)
  const [viewing, setViewing] = useState<CloudReportContent | null>(null)
  const [viewingTitle, setViewingTitle] = useState('阶段关系报告')
  const [viewingExport, setViewingExport] = useState<ExportableReport | null>(null)
  const [exportingReport, setExportingReport] = useState<ExportableReport[] | null>(null)
  const [evidence, setEvidence] = useState<string[] | null>(null)
  const [rawReport, setRawReport] = useState<{ title: string; content: unknown } | null>(null)
  const [retryConsent, setRetryConsent] = useState(false)
  const [retryingStageId, setRetryingStageId] = useState<string | null>(null)
  const [linkingReportId, setLinkingReportId] = useState<string | null>(null)

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [rows, reportItems, archiveResult, initialCoverage] = await Promise.all([
        fetchAllContactMessages(token, contact.id),
        listReports(token, 500),
        loadArchive(token, contact.id),
        loadCoverage(token, contact.id),
      ])
      const contactReports = reportItems.filter((report) => report.contactId === contact.id)
      const sourceMessages = rows.map(toSourceMessage)
      setMessages(sourceMessages)
      setReports(contactReports)
      let cov = initialCoverage

      let current = archiveResult.item
      // 首次打开且已有报告：用最早一份报告建立基线，不重复调用模型。
      if (!current && contactReports.length > 0) {
        const oldest = contactReports[contactReports.length - 1]
        if (oldest && isReportContent(oldest.content)) {
          const baseline = buildBaseline(oldest.content, {
            contactName: contact.displayName,
            reportId: oldest.id,
          })
          // 基线创建时同时保存六维互动快照与双方表达风格快照，保证之后可长期追踪。
          const metricSnapshot = buildRelationSnapshot(sourceMessages, {
            from: baseline.firstAt,
            to: baseline.lastAt,
            label:
              baseline.firstAt === null || baseline.lastAt === null
                ? '初始基线（按最早消息推算）'
                : '初始基线（报告范围）',
            derived: baseline.firstAt === null || baseline.lastAt === null,
          })
          const styleSnapshot = buildStyleSnapshot(sourceMessages, {
            contactId: contact.id,
            stageId: null,
            window: {
              from: null,
              to: baseline.lastAt,
              label: '初始基线时段',
              derived: baseline.lastAt === null,
            },
          })
          current = await saveBaseline(token, contact.id, {
            contactName: contact.displayName,
            baseline: { ...baseline, metricSnapshot, styleSnapshot },
            baselineReportId: oldest.id,
            baselineAt: oldest.createdAt,
          })
          // 只回填能证明的消息；旧报告的时间范围只作为“待确认”，不算已分析。
          const legacyRanges = contactReports
            .map((report) => (isReportContent(report.content) ? report.content.scope : null))
            .filter((scope): scope is CloudReportContent['scope'] => scope !== null)
            .map((scope) => ({ firstAt: scope.firstAt, lastAt: scope.lastAt }))
          await backfillCoverage(token, contact.id, legacyRanges)
          cov = await loadCoverage(token, contact.id)
        }
      }
      setCoverage(cov)
      setArchive(current)
      setStages(archiveResult.stages)
      setOrphanReports(archiveResult.orphanReports)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取关系档案失败')
    } finally {
      setLoading(false)
    }
  }, [contact.displayName, contact.id, token])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void reload()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [reload])

  const split = useMemo(
    () => splitCoverage(messages, coverage, includeUncertain),
    [messages, coverage, includeUncertain],
  )

  const stageReports = useMemo(
    () =>
      stages
        .filter((stage) => stage.reportId)
        .map((stage) => reports.find((report) => report.id === stage.reportId))
        .filter(
          (report): report is CloudReport =>
            report !== undefined &&
            report.contactId === contact.id &&
            isReportContent(report.content),
        ),
    [contact.id, reports, stages],
  )

  const completedStages = useMemo(
    () => stages.filter((stage) => stage.status === 'completed'),
    [stages],
  )

  const unfinishedStages = useMemo(
    () => stages.filter((stage) => stage.status === 'pending' || stage.status === 'failed'),
    [stages],
  )

  // 未完成批次的消息保留给该批次独立恢复，新批次不再重复分析，避免新旧批次重叠。
  const reservedMessageIds = useMemo(
    () => new Set(unfinishedStages.flatMap((stage) => stage.messageIds)),
    [unfinishedStages],
  )
  const analysisBatch = useMemo(
    () => split.toAnalyze.filter((message) => !reservedMessageIds.has(message.id)),
    [split.toAnalyze, reservedMessageIds],
  )

  const radar = useMemo(
    () =>
      archive?.baseline
        ? buildRadar(archive.baseline, archive.baselineDimensions, completedStages)
        : [],
    [archive, completedStages],
  )
  const relationHistory = useMemo(
    () =>
      archive?.baseline ? collectRelationHistory(messages, archive.baseline, completedStages) : [],
    [archive, messages, completedStages],
  )
  const relationBaselinePoint = relationHistory[0] ?? null
  const defaultRelationPoint = useMemo(() => {
    // 默认展示最近一个仍有可用指标的阶段；若最新阶段样本不足，不让整张图看起来像“全部缺失”。
    const usable = [...relationHistory]
      .reverse()
      .find((point) => point.metrics.some((metric) => metric.value !== null))
    return usable ?? relationHistory[relationHistory.length - 1] ?? null
  }, [relationHistory])
  const activeRelationPoint = useMemo(() => {
    if (relationHistory.length === 0) return null
    return relationHistory.find((point) => point.id === selectedPointId) ?? defaultRelationPoint
  }, [relationHistory, selectedPointId, defaultRelationPoint])
  const relationAxes = useMemo(
    () =>
      RADAR_DIMENSION_DEFINITIONS.map((item) => ({
        key: item.key,
        label: item.label,
        shortLabel: item.shortLabel,
      })),
    [],
  )
  const relationSeries = useMemo(() => {
    if (!activeRelationPoint) return []
    const valuesOf = (point: typeof activeRelationPoint) =>
      Object.fromEntries(point.metrics.map((metric) => [metric.key, metric.value]))
    const list: RadarSeries[] = []
    if (activeRelationPoint.id === relationBaselinePoint?.id) {
      return [
        {
          id: 'baseline',
          label: '初始基线',
          color: 'var(--color-sage)',
          values: valuesOf(activeRelationPoint),
        },
      ]
    }
    // 选中的阶段放在第一位：顶点数值标签跟随当前查看的阶段，基线作为虚线参考层。
    list.push({
      id: activeRelationPoint.id,
      label: activeRelationPoint.comparable
        ? activeRelationPoint.label
        : `${activeRelationPoint.label}（指标版本不同，仅单独展示）`,
      color: 'var(--color-accent)',
      values: valuesOf(activeRelationPoint),
    })
    if (relationBaselinePoint && activeRelationPoint.comparable) {
      list.push({
        id: 'baseline',
        label: '初始基线',
        color: 'var(--color-line-strong)',
        dashed: true,
        values: valuesOf(relationBaselinePoint),
      })
    }
    return list
  }, [activeRelationPoint, relationBaselinePoint])
  const timelineEvents = useMemo(
    () =>
      archive?.baseline
        ? buildTimeline({ messages, stages: completedStages, baseline: archive.baseline })
        : [],
    [archive, messages, completedStages],
  )
  const filteredTimeline = useMemo(
    () =>
      timelineFilter === 'all'
        ? timelineEvents
        : timelineEvents.filter((event) => event.type === timelineFilter),
    [timelineEvents, timelineFilter],
  )
  const mismatch = useMemo(
    () =>
      archive?.baseline
        ? buildMismatchView(archive.baseline, completedStages, reports)
        : { needs: [], expressions: [], suggestions: [] },
    [archive, completedStages, reports],
  )
  const activeDimension =
    activeRelationPoint?.metrics.find((item) => item.key === selectedDimension) ?? null
  const activeBaselineDimension =
    relationBaselinePoint?.metrics.find((item) => item.key === selectedDimension) ?? null
  const timelineTypes = useMemo(
    () => Array.from(new Set(timelineEvents.map((event) => event.type))),
    [timelineEvents],
  )
  const radarStatusByKey = useMemo(() => new Map(radar.map((row) => [row.key, row])), [radar])

  function openEvidence(ids: string[]) {
    if (ids.length === 0) {
      toast.show({ title: '这条结论暂时没有可回查的原始消息', tone: 'info' })
      return
    }
    setEvidence(ids)
  }

  function openReportContent(
    content: CloudReportContent,
    title: string,
    exportable?: ExportableReport,
  ) {
    setViewingTitle(title)
    setViewing(content)
    setViewingExport(
      exportable ?? {
        id: title,
        title,
        kind: 'history',
        createdAt: new Date().toISOString(),
        contactId: contact.id,
        content,
      },
    )
  }

  function startArchive(kind: '关系档案' | '报告整合', count: number, resuming = false) {
    const controller = new AbortController()
    const { signal } = controller
    const path = routes.contactDetail(contact.id) + '?tab=archive'
    const task = beginTask(
      {
        key: 'archive:' + contact.id,
        kind,
        name: contact.displayName,
        contactId: contact.id,
        path,
        platform: contact.source === 'qq' ? 'qq' : 'wechat',
        stage: '核对分析范围',
        progress: count + (kind === '关系档案' ? ' 条消息' : ' 份报告'),
        stop: () => {
          task?.patch({ control: 'stopping' })
          controller.abort()
        },
      },
      resuming,
    )
    if (!task) {
      setError('该联系人已有档案任务，请在任务中心查看。')
      return
    }
    return {
      ...task,
      signal,
      done: (id?: string | null) =>
        task.finish('completed', {
          path: id ? '/analysis?report=' + encodeURIComponent(id) : path,
          stage: id ? '报告已保存' : '已保存阶段变化',
        }),
      fail: (e: unknown) =>
        task.finish(
          signal.aborted ? 'cancelled' : 'failed',
          { detail: signal.aborted ? '已停止' : e instanceof Error ? e.message : '档案处理失败' },
          e,
        ),
    }
  }
  async function handleIntegrate() {
    if (stageReports.length < 2) return
    const task = startArchive('报告整合', stageReports.length)
    if (!task) return
    setIntegrating(true)
    setError(null)
    try {
      await task.wait(task.signal)
      const resolved = await resolveSelection(selection)
      if (!resolved) {
        throw new Error('所选模型不可用，请先在模型管理中确认已保存 API Key 并选择受支持的模型')
      }
      const memoryContext = await fetchMemoryContext(token, {
        kind: 'analysis',
        contactId: contact.id,
        maxChars: 1400,
      })
        .then((context) => context.text || null)
        .catch(() => null)
      task.patch({ model: resolved.model, stage: '整合历史报告' })
      const generated = await integrateReports({
        signal: task.signal,
        onPhase: (phase, n, total) =>
          task.patch({
            stage: phase === 'merge' ? '合并分组 ' + (n + 1) + ' / ' + total : '生成整合报告',
          }),
        reuseScope: { token, contactId: contact.id, context: ['archive', contact.source] },
        provider: resolved,
        thinkingLevel,
        memoryContext,
        projectTitle: `${contact.displayName} · 长期关系报告`,
        reports: stageReports.map((report) => ({
          id: report.id,
          title: report.title,
          content: report.content as CloudReportContent,
          createdAt: report.createdAt,
        })),
      })
      task.signal.throwIfAborted()
      task.patch({ stage: '保存整合报告', stop: undefined })
      const saved = await saveReport(token, {
        contactId: contact.id,
        conversationId: contact.conversationIds[0] ?? null,
        title: `${contact.displayName} · 长期关系报告`,
        content: generated.report,
        modelProvider: resolved.config.providerId,
        modelName: resolved.model,
        reportKind: 'integrated',
        sourceReportIds: stageReports.map((report) => report.id),
      })
      task.done(saved.id)
      setIntegrateConsent(false)
      void reload().catch(() => setError('报告已保存，请重新打开档案刷新。'))
    } catch (cause) {
      task.fail(cause)
      if (task.signal.aborted) return
      setError(cause instanceof Error ? cause.message : '整合长期报告失败')
    } finally {
      setIntegrating(false)
    }
  }

  /**
   * 阶段完成前保存两份快照：关系互动（本阶段窗口）与双方表达风格（从最早消息到本阶段结束的累计窗口）。
   * 只写入阶段记录的 change_summary，不新增表、不改覆盖与批次逻辑。
   */
  async function saveStageSnapshots(
    stageId: string,
    batch: AnalysisSourceMessage[],
    result: ArchiveChangeResult,
    stageIndex: number,
  ) {
    const timestamps = batch
      .map((message) => message.timestamp)
      .filter((value): value is number => typeof value === 'number')
    const from = timestamps.length > 0 ? Math.min(...timestamps) : null
    const to = timestamps.length > 0 ? Math.max(...timestamps) : null
    const metricSnapshot = buildRelationSnapshot(batch, {
      from,
      to,
      label: `阶段 ${stageIndex}（本阶段分析范围）`,
      derived: from === null || to === null,
    })
    const styleSnapshot = buildStyleSnapshot(messages, {
      contactId: contact.id,
      stageId,
      window: {
        from: null,
        to,
        label: `截至阶段 ${stageIndex}（累计窗口）`,
        derived: true,
      },
    })
    await patchStage(token, contact.id, stageId, {
      changeSummary: { ...result, metricSnapshot, styleSnapshot },
    })
  }

  async function handleAnalyze() {
    const batch = analysisBatch
    if (!archive?.baseline || batch.length === 0) return
    const task = startArchive('关系档案', batch.length)
    if (!task) return
    setRunning(true)
    setError(null)
    let stageId: string | null = null
    try {
      await task.wait(task.signal)
      const resolved = await resolveSelection(selection)
      if (!resolved) {
        throw new Error('所选模型不可用，请先在模型管理中确认已保存 API Key 并选择受支持的模型')
      }
      task.patch({ model: resolved.model, stage: '登记阶段' })
      const timestamps = batch
        .map((message) => message.timestamp)
        .filter((value): value is number => value !== null)

      // 1. 先登记任务：同一批消息只会有一个阶段记录，登记阶段不会调用模型。
      const prepared = await prepareStage(token, contact.id, {
        messageIds: batch.map((message) => message.id),
        rangeStart: timestamps.length > 0 ? new Date(Math.min(...timestamps)).toISOString() : null,
        rangeEnd: timestamps.length > 0 ? new Date(Math.max(...timestamps)).toISOString() : null,
        provider: resolved.config.providerId,
        model: resolved.model,
      })
      stageId = prepared.item.id
      if (prepared.item.status === 'completed') {
        task.done(prepared.item.reportId)
        void reload().catch(() => setError('已完成，请重新打开档案刷新。'))
        return
      }

      // 2. 已有持久化结果时直接复用，不重复调用模型、不重复计费。
      let result = (prepared.item.changeSummary as ArchiveChangeResult | null) ?? null
      if (!result || !Array.isArray(result.dimensions)) {
        // 只读取当前联系人的长期记忆，作为变化判断的背景参考；失败不阻断分析。
        const memoryContext = await fetchMemoryContext(token, {
          kind: 'analysis',
          contactId: contact.id,
          maxChars: 1200,
        })
          .then((context) => context.text || null)
          .catch(() => null)
        task.signal.throwIfAborted()
        task.patch({ stage: '分析阶段变化', model: resolved.model })
        const detected = await detectChange({
          signal: task.signal,
          scope: { token, contactId: contact.id, context: [contact.source, batch] },
          resolved,
          thinkingLevel,
          baseline: archive.baseline,
          messages: batch,
          memoryContext,
        })
        result = {
          ...detected.result,
          meta: { latencyMs: detected.latencyMs, usage: detected.usage },
        }
        await patchStage(token, contact.id, stageId, { changeSummary: result, status: 'pending' })
      }

      // 3. 报告正文由已落库结果确定性构造；报告、覆盖与阶段在同一事务内完成。
      const reportContent = result.stageReport
        ? buildStageReportContent({
            result,
            messages: batch,
            contact: {
              id: contact.id,
              name: contact.displayName,
              conversationId: contact.conversationIds[0] ?? null,
              isGroup: contact.kind === 'group',
            },
            providerId: resolved.config.providerId,
            model: resolved.model,
            latencyMs: result.meta?.latencyMs ?? 0,
            usage: result.meta?.usage ?? null,
          })
        : null
      task.signal.throwIfAborted()
      task.patch({ stage: '保存阶段结果', stop: undefined })
      await saveStageSnapshots(stageId, batch, result, prepared.item.stageIndex)
      const saved = await completeStage(token, contact.id, stageId, {
        reportTitle: `${contact.displayName} · 阶段关系报告`,
        reportContent: reportContent ?? undefined,
        currentState: {
          level: result.level,
          summary: result.summary,
          updatedAt: new Date().toISOString(),
        },
      })
      // 阶段分析完成后增量更新长期记忆；失败不影响阶段结果与界面。
      void autoUpdateMemories({
        token,
        provider: resolved,
        contactId: contact.id,
        contactName: contact.displayName,
        platform: contact.source,
        isGroup: contact.kind === 'group',
        trigger: 'archive',
        sourceId: prepared.item.id,
        thinkingLevel,
      }).catch(() => undefined)
      task.done(saved.reportId)
      setConsent(false)
      void reload().catch(() => setError('已保存，请重新打开档案刷新。'))
    } catch (cause) {
      task.fail(cause)
      if (task.signal.aborted) return
      const message = cause instanceof Error ? cause.message : '分析新增消息失败'
      setError(message)
      if (stageId) {
        // 明确保留失败状态，允许安全重试；覆盖记录不会提前写入。
        await patchStage(token, contact.id, stageId, {
          status: 'failed',
          lastError: message,
        }).catch(() => {})
      }
    } finally {
      setRunning(false)
    }
  }

  function openStageReport(stage: ArchiveStageRecord) {
    const report = stage.reportId ? reports.find((item) => item.id === stage.reportId) : undefined
    if (report && isReportContent(report.content)) {
      openReportContent(report.content, report.title, {
        id: report.id,
        title: report.title,
        kind: report.reportKind === 'integrated' ? 'integrated' : 'stage',
        createdAt: report.createdAt,
        contactId: report.contactId,
        content: report.content,
      })
      return
    }
    if (isReportContent(stage.reportContent)) {
      openReportContent(stage.reportContent, '阶段关系报告', {
        id: `stage:${stage.id}`,
        title: '阶段关系报告',
        kind: stage.kind === 'integrated' ? 'integrated' : 'stage',
        createdAt: stage.createdAt,
        contactId: stage.contactId,
        content: stage.reportContent,
      })
      return
    }
    toast.show({ title: '没有找到对应的阶段报告', tone: 'warn' })
  }

  function persistedResultOf(stage: ArchiveStageRecord): ArchiveChangeResult | null {
    const value = stage.changeSummary
    return value && Array.isArray(value.dimensions) ? (value as ArchiveChangeResult) : null
  }

  /** 独立恢复旧批次：有持久化结果就直接复用，不重复调用模型；失败仍保留原批次。 */
  async function handleRetryStage(stage: ArchiveStageRecord) {
    if (!archive?.baseline || retryingStageId) return
    const batch = messages.filter((message) => stage.messageIds.includes(message.id))
    if (batch.length === 0) {
      toast.show({ title: '这批消息已不存在，无法恢复分析', tone: 'warn' })
      return
    }
    const task = startArchive('关系档案', batch.length, true)
    if (!task) return
    setRetryingStageId(stage.id)
    setError(null)
    try {
      await task.wait(task.signal)
      let result = persistedResultOf(stage)
      let resolved: Awaited<ReturnType<typeof resolveSelection>> = null
      if (!result) {
        resolved = await resolveSelection(selection)
        if (!resolved) {
          throw new Error('所选模型不可用，请先在模型管理中确认已保存 API Key 并选择受支持的模型')
        }
        const memoryContext = await fetchMemoryContext(token, {
          kind: 'analysis',
          contactId: contact.id,
          maxChars: 1200,
        })
          .then((context) => context.text || null)
          .catch(() => null)
        task.signal.throwIfAborted()
        task.patch({ stage: '分析阶段变化', model: resolved.model })
        const detected = await detectChange({
          signal: task.signal,
          scope: { token, contactId: contact.id, context: [contact.source, batch] },
          resolved,
          thinkingLevel,
          baseline: archive.baseline,
          messages: batch,
          memoryContext,
        })
        result = {
          ...detected.result,
          meta: { latencyMs: detected.latencyMs, usage: detected.usage },
        }
        await patchStage(token, contact.id, stage.id, {
          changeSummary: result,
          status: 'pending',
          lastError: null,
        })
      }

      let reportContent = isReportContent(stage.reportContent) ? stage.reportContent : null
      if (!reportContent && result.stageReport) {
        resolved = resolved ?? (await resolveSelection(selection))
        if (!resolved) {
          throw new Error('所选模型不可用，无法重建阶段报告')
        }
        reportContent = buildStageReportContent({
          result,
          messages: batch,
          contact: {
            id: contact.id,
            name: contact.displayName,
            conversationId: contact.conversationIds[0] ?? null,
            isGroup: contact.kind === 'group',
          },
          providerId: resolved.config.providerId,
          model: resolved.model,
          latencyMs: result.meta?.latencyMs ?? 0,
          usage: result.meta?.usage ?? null,
        })
      }

      task.signal.throwIfAborted()
      task.patch({ stage: '保存阶段结果', stop: undefined })
      await saveStageSnapshots(stage.id, batch, result, stage.stageIndex)
      const saved = await completeStage(token, contact.id, stage.id, {
        reportTitle: `${contact.displayName} · 阶段关系报告`,
        reportContent: reportContent ?? undefined,
        currentState: {
          level: result.level,
          summary: result.summary,
          updatedAt: new Date().toISOString(),
        },
      })
      if (resolved) {
        // 恢复阶段同样可能带来新消息：完成后增量更新长期记忆。
        void autoUpdateMemories({
          token,
          provider: resolved,
          contactId: contact.id,
          contactName: contact.displayName,
          platform: contact.source,
          isGroup: contact.kind === 'group',
          trigger: 'archive',
          sourceId: stage.id,
          thinkingLevel,
        }).catch(() => undefined)
      }
      task.done(saved.reportId)
      void reload().catch(() => setError('已保存，请重新打开档案刷新。'))
    } catch (cause) {
      task.fail(cause)
      if (task.signal.aborted) return
      const message = cause instanceof Error ? cause.message : '恢复分析失败'
      setError(message)
      // 阶段已经完成时，刷新等后续失败不能再把它改回失败状态。
      if (!task.signal.aborted) {
        await patchStage(token, contact.id, stage.id, {
          status: 'failed',
          lastError: message,
        }).catch(() => {})
      }
    } finally {
      setRetryingStageId(null)
    }
  }

  /** 人工关联孤儿报告前再次确认；服务端还会独立校验全部证据。 */
  async function handleLinkOrphan(report: ArchiveOrphanReport, stage: ArchiveStageRecord) {
    const evidenceIds = evidenceIdsOfReport(report.content)
    const confirmed = await confirmAction(
      '确认关联阶段报告',
      `将把「${report.title}」关联到阶段 ${stage.stageIndex}。\n` +
        `关联依据：报告中的 ${evidenceIds.length} 条证据消息全部属于该阶段。\n` +
        '报告内容不会被修改，关联后仍会保留原始记录。',
      '确认关联',
    )
    if (!confirmed) return
    setLinkingReportId(report.id)
    setError(null)
    try {
      await linkOrphanReport(token, contact.id, report.id, stage.id)
      toast.show({ title: '历史报告已关联到阶段', tone: 'success' })
      await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '关联历史报告失败')
    } finally {
      setLinkingReportId(null)
    }
  }

  if (loading) {
    return (
      <div className="flex flex-col gap-4">
        <ContactIdentity contact={contact} />
        <Card className="flex items-center gap-3 p-5 text-[13px] text-ink-muted">
          <span className="size-4 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
          正在读取关系档案…
        </Card>
      </div>
    )
  }

  if (!archive?.baseline) {
    return (
      <div className="flex flex-col gap-4">
        <ContactIdentity contact={contact} />
        <Card className="flex flex-col gap-3 p-5">
          <div className="flex items-start gap-2">
            <Icon name="analysis" size={16} className="mt-0.5 text-ink-muted" />
            <div className="flex flex-col gap-1">
              <p className="text-[13px] font-medium text-ink">还没有关系基线</p>
              <p className="text-[12px] leading-relaxed text-ink-soft">
                先到「分析报告」完成首次分析。报告生成后会直接提取为长期档案的基线，不会额外调用模型。
              </p>
            </div>
          </div>
          {error ? (
            <p role="alert" className="text-[12px] text-danger">
              {error}
            </p>
          ) : null}
        </Card>
      </div>
    )
  }

  const baseline = archive.baseline
  const latestStage = completedStages.at(-1) ?? null
  const baselineReport = archive.baselineReportId
    ? (reports.find((report) => report.id === archive.baselineReportId) ?? null)
    : null
  const latestReadableReport = [...reports]
    .filter((report) => report.contactId === contact.id && isReportContent(report.content))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
  const latestReportContent =
    latestReadableReport && isReportContent(latestReadableReport.content)
      ? restoreReportForDisplay(latestReadableReport.content)
      : null
  const latestRadarValues = latestReportContent ? radarSeriesOf(latestReportContent) : null
  const latestRadarHasValue = Boolean(
    latestRadarValues && relationRadarAxes.some((axis) => latestRadarValues[axis.key] !== null),
  )
  const pendingTasks: Array<{ key: string; label: string; action: () => void }> = []
  if (unfinishedStages.length > 0) {
    pendingTasks.push({
      key: 'unfinished',
      label: `${unfinishedStages.length} 个分析批次尚未完成，可独立恢复`,
      action: () => setTab('stages'),
    })
  }
  if (split.uncertainMessages.length > 0) {
    pendingTasks.push({
      key: 'uncertain',
      label: `${split.uncertainMessages.length.toLocaleString('zh-CN')} 条历史消息无法确认是否分析过`,
      action: () => setTab('stages'),
    })
  }
  if (orphanReports.length > 0) {
    pendingTasks.push({
      key: 'orphan',
      label: `${orphanReports.length} 份历史报告尚未关联阶段`,
      action: () => setTab('stages'),
    })
  }
  if (split.pending.length > 0) {
    pendingTasks.push({
      key: 'pending',
      label: `${split.pending.length.toLocaleString('zh-CN')} 条新消息等待分析`,
      action: () => {
        document
          .getElementById('archive-analyze')
          ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      },
    })
  }

  return (
    <div className="flex flex-col gap-4">
      <ContactIdentity contact={contact} />

      {error ? (
        <Card tone="muted" className="border-danger/30 px-4 py-3">
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        </Card>
      ) : null}

      {unfinishedStages.length > 0 ? (
        <Card tone="muted" className="flex flex-wrap items-center gap-2 px-4 py-2.5">
          <Badge tone="warn" dot>
            {unfinishedStages.length} 个分析批次尚未完成
          </Badge>
          <span className="text-[11px] text-ink-muted">
            阶段 {unfinishedStages.map((stage) => stage.stageIndex).join('、')}{' '}
            会保留在原批次中独立恢复； 已持久化的结果会直接复用，不重复调用模型。
          </span>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setTab('stages')}>
            去处理
          </Button>
        </Card>
      ) : null}

      <Tabs
        items={archiveTabs}
        value={tab}
        onChange={setTab}
        label="关系档案分区"
        idPrefix="archive-detail"
      />

      {tab === 'overview' ? (
        <div
          {...tabPanelProps('archive-detail', 'overview')}
          className="flex flex-col gap-4 animate-fade-in"
        >
          {archive.currentState ? (
            <Card className="flex flex-col gap-2 p-5">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-ink">当前关系状态</h3>
                <Badge tone={levelTone[archive.currentState.level] ?? 'neutral'} dot>
                  {changeLevelLabels[archive.currentState.level] ?? '有更新'}
                </Badge>
                <span className="text-[11px] text-ink-muted">
                  更新于 {formatTime(archive.currentState.updatedAt)}
                </span>
              </div>
              <p className="text-[13px] leading-relaxed text-ink-soft">
                {archive.currentState.summary || '本次阶段没有给出进一步的总体判断。'}
              </p>
              <p className="text-[11px] text-ink-muted">
                这是最近一次阶段分析的结论，不是对关系好坏的评分；单次事件不会直接改变长期判断。
              </p>
            </Card>
          ) : null}

          {latestReportContent ? (
            <Card className="flex flex-col gap-3 p-5">
              <h3 className="text-sm font-semibold text-ink">最近一次关系分析</h3>
              <p className="text-[15px] font-medium leading-relaxed text-ink">
                {latestReportContent.headline}
              </p>
              <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                {latestReportContent.overview}
              </p>
              {latestReportContent.changeSummary ? (
                <p className="text-[13px] leading-relaxed text-ink-soft">
                  相比之前：{latestReportContent.changeSummary}
                </p>
              ) : null}
              {latestReportContent.highlights ? (
                <p className="text-[13px] leading-relaxed text-ink-soft">
                  最值得关注：{latestReportContent.highlights}
                </p>
              ) : null}
              {latestRadarHasValue && latestRadarValues ? (
                <DimensionRadar
                  className="mx-auto"
                  axes={[...relationRadarAxes]}
                  series={[
                    {
                      id: 'latest',
                      label: '当前关系状态',
                      color: 'var(--color-accent)',
                      values: latestRadarValues,
                    },
                  ]}
                  ariaLabel="最近一次关系雷达"
                />
              ) : null}
              {latestReportContent.advice ? (
                <p className="text-[13px] leading-relaxed text-ink-soft">
                  近期建议：{latestReportContent.advice}
                </p>
              ) : null}
            </Card>
          ) : null}

          <Card className="flex flex-col gap-3 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">初始基线与最近阶段</h3>
              <span className="text-[11px] text-ink-muted">
                {formatTime(archive.baselineAt)} 建立 · 分析{' '}
                {baseline.analyzedMessages.toLocaleString('zh-CN')} 条消息
              </span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2">
                <p className="text-[11px] font-medium text-ink-soft">初始基线</p>
                <p className="mt-1 line-clamp-3 text-[11px] leading-relaxed text-ink-muted">
                  {baseline.currentState || '已保存初始关系状态，详情见初始分析报告。'}
                </p>
                <p className="mt-1 text-[10px] text-ink-muted">
                  覆盖消息 {baseline.analyzedMessages.toLocaleString('zh-CN')} 条
                </p>
              </div>
              <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2">
                <p className="text-[11px] font-medium text-ink-soft">最近阶段</p>
                {latestStage ? (
                  <>
                    <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
                      阶段 {latestStage.stageIndex} · {formatTime(latestStage.rangeStart)} 至{' '}
                      {formatTime(latestStage.rangeEnd)}
                    </p>
                    <p className="mt-1 text-[10px] text-ink-muted">
                      {latestStage.messageCount} 条消息 ·{' '}
                      {changeLevelLabels[latestStage.changeLevel]}
                    </p>
                  </>
                ) : (
                  <p className="mt-1 text-[11px] text-ink-muted">
                    还没有增量阶段，当前只有初始基线。
                  </p>
                )}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {baselineReport && isReportContent(baselineReport.content) ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    openReportContent(
                      baselineReport.content as CloudReportContent,
                      baselineReport.title,
                      {
                        id: baselineReport.id,
                        title: baselineReport.title,
                        kind: 'stage',
                        createdAt: baselineReport.createdAt,
                        contactId: baselineReport.contactId,
                        content: baselineReport.content as CloudReportContent,
                      },
                    )
                  }
                >
                  查看初始分析报告
                </Button>
              ) : null}
              <Link
                to={`${routes.advisor}?contactId=${encodeURIComponent(contact.id)}`}
                className={linkButtonClass('secondary', 'sm')}
              >
                打开沟通顾问
              </Link>
              <Button size="sm" variant="ghost" onClick={() => setTab('stages')}>
                查看阶段与报告
              </Button>
            </div>
          </Card>

          <Card id="archive-analyze" className="flex flex-col gap-3 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">新增阶段</h3>
              <Badge tone={analysisBatch.length > 0 ? 'accent' : 'neutral'} dot>
                未分析消息 {split.pending.length.toLocaleString('zh-CN')} 条
              </Badge>
            </div>
            <p className="text-[11px] leading-relaxed text-ink-muted">
              只分析没有确认分析过的消息；已确认分析的消息不会重复发送，也不会重复计费。同一批消息重复提交会复用已有结果。
            </p>

            {split.uncertainMessages.length > 0 ? (
              <div className="flex flex-col gap-1.5 rounded-md border border-warn/25 bg-warn-soft px-3 py-2">
                <p className="text-[11px] leading-relaxed text-warn">
                  有 {split.uncertainMessages.length.toLocaleString('zh-CN')}{' '}
                  条历史消息来自缺少精确消息清单的旧报告，无法确认是否真正分析过。
                  默认不会重复分析，也不会计入已分析。
                </p>
                <label className="flex items-start gap-2 text-[11px] text-ink-soft">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={includeUncertain}
                    onChange={(event) => setIncludeUncertain(event.target.checked)}
                    disabled={running}
                  />
                  将待确认历史消息一并重新分析（会产生模型费用）
                </label>
              </div>
            ) : null}

            {reservedMessageIds.size > 0 ? (
              <p className="rounded-md border border-line bg-surface-muted px-3 py-2 text-[11px] leading-relaxed text-ink-muted">
                有 {reservedMessageIds.size.toLocaleString('zh-CN')}{' '}
                条消息属于尚未完成的批次，已保留给对应批次独立恢复，
                不会在本批次重复分析或重复计费。
              </p>
            ) : null}

            {analysisBatch.length === 0 ? (
              <p className="text-[12px] text-ink-muted">
                当前没有需要分析的新消息。导入新增时间段后会自动出现在这里。
              </p>
            ) : (
              <>
                <ModelSelect
                  options={options}
                  selection={selection}
                  onChange={setSelection}
                  disabled={running}
                />
                <ThinkingLevelSelect
                  providerId={selection?.providerId}
                  model={selection?.model}
                  level={thinkingLevel}
                  onChange={setThinkingLevel}
                  disabled={running}
                />
                <label className="flex items-start gap-2 text-[12px] leading-relaxed text-ink-soft">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={consent}
                    onChange={(event) => setConsent(event.target.checked)}
                    disabled={running}
                  />
                  我同意把本次 {analysisBatch.length}{' '}
                  条聊天记录发送给所选模型，用于判断关系变化；仅在出现局部或显著变化时生成阶段报告。
                </label>
                <Button
                  size="md"
                  disabled={running || !consent || !selection || analysisBatch.length < 3}
                  onClick={() => void handleAnalyze()}
                  className="self-start"
                >
                  {running ? '正在分析新增消息…' : '分析新增消息'}
                </Button>
                {analysisBatch.length < 3 ? (
                  <p className="text-[11px] text-ink-muted">
                    本次可分析消息少于 3 条，暂时无法做出可靠判断。
                  </p>
                ) : null}
              </>
            )}
          </Card>

          <Card className="flex flex-col gap-2 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">最近一次真实变化</h3>
              {latestStage ? (
                <span className="text-[11px] text-ink-muted">阶段 {latestStage.stageIndex}</span>
              ) : null}
            </div>
            <p className="text-[12px] leading-relaxed text-ink-soft">
              {latestStage?.changeSummary?.summary ??
                '还没有阶段变化结果。完成首次分析或增量分析后，这里会显示最近一次有证据支持的变化。'}
            </p>
            <Button
              size="sm"
              variant="ghost"
              className="self-start"
              onClick={() => setTab('stages')}
            >
              在阶段与报告中回看
            </Button>
          </Card>

          <Card className="flex flex-col gap-3 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">关键维度</h3>
              <span className="text-[11px] text-ink-muted">行为指标，不是关系好坏评分</span>
            </div>
            <OptionGroup
              className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3"
              value={selectedDimension ?? ''}
            >
              {(activeRelationPoint?.metrics ?? []).map((metric) => (
                <button
                  key={metric.key}
                  type="button"
                  onClick={() => {
                    setSelectedDimension(metric.key)
                    setTab('overview')
                  }}
                  data-selected={selectedDimension === metric.key}
                  className="option-card flex items-center justify-between gap-2 px-3 py-2 text-left"
                >
                  <span className="min-w-0 flex-1 truncate text-[12px] text-ink">
                    {metric.label}
                  </span>
                  {metric.value === null ? (
                    <span className="text-[11px] text-ink-muted">证据不足</span>
                  ) : (
                    <span className="flex items-baseline gap-1 tabular-nums">
                      <span className="text-[14px] font-semibold text-ink">{metric.value}</span>
                      <span className="text-[10px] text-ink-muted">%</span>
                    </span>
                  )}
                  <span className="text-[10px] text-ink-muted">
                    {compactDirectionLabels[metric.direction]}
                  </span>
                </button>
              ))}
            </OptionGroup>
          </Card>

          <Card className="flex flex-col gap-2 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">待处理事项</h3>
              <Badge tone={pendingTasks.length > 0 ? 'warn' : 'neutral'} dot>
                {pendingTasks.length} 项
              </Badge>
            </div>
            {pendingTasks.length === 0 ? (
              <p className="text-[12px] text-ink-muted">当前没有需要处理的档案任务。</p>
            ) : (
              <ul className="flex flex-col divide-y divide-line/70">
                {pendingTasks.map((task) => (
                  <li
                    key={task.key}
                    className="flex flex-wrap items-center gap-2 py-2 first:pt-0 last:pb-0"
                  >
                    <span className="min-w-0 flex-1 text-[12px] text-ink-soft">{task.label}</span>
                    <Button size="sm" variant="ghost" onClick={task.action}>
                      去处理
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      ) : null}

      {tab === 'overview' ? (
        <div
          {...tabPanelProps('archive-detail', 'radar')}
          className="flex flex-col gap-3 animate-fade-in"
        >
          <Card className="flex flex-col gap-4 p-5">
            <SectionHeading
              level={3}
              title="关系互动变化雷达"
              description="六维强度表示行为出现频率，不是关系好坏评分；缺失维度显示证据不足。"
            />
            {activeRelationPoint && relationBaselinePoint ? (
              <>
                <div className="flex flex-col gap-2">
                  <OptionGroup
                    className="flex flex-wrap items-center gap-1.5"
                    role="group"
                    aria-label="选择要查看的阶段"
                    value={activeRelationPoint.id}
                  >
                    {relationHistory.map((point) => {
                      const active = point.id === activeRelationPoint.id
                      return (
                        <ChoiceChip
                          key={point.id}
                          pressed={active}
                          onClick={() => setSelectedPointId(point.id)}
                          className="h-7 px-2.5 text-[11px]"
                        >
                          {point.label}
                        </ChoiceChip>
                      )
                    })}
                  </OptionGroup>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ink-muted">
                    <span>
                      {relationBaselinePoint.window.label} · 文本消息{' '}
                      {relationBaselinePoint.window.textMessages} 条 ·{' '}
                      {relationBaselinePoint.source === 'saved' ? '已保存快照' : '按消息回溯计算'}
                    </span>
                    <span>
                      {activeRelationPoint.window.label} · 文本消息{' '}
                      {activeRelationPoint.window.textMessages} 条 ·{' '}
                      {activeRelationPoint.source === 'saved'
                        ? '已保存快照'
                        : activeRelationPoint.source === 'derived'
                          ? '按消息回溯计算（未保存快照）'
                          : '实时计算'}
                    </span>
                  </div>
                </div>

                <DimensionRadar
                  className="mx-auto"
                  axes={relationAxes}
                  series={relationSeries}
                  ariaLabel={`关系互动雷达图：初始基线与${activeRelationPoint.label}`}
                  onSelect={(key) => setSelectedDimension(key as RadarDimensionKey)}
                />

                {relationBaselinePoint.window.derived ? (
                  <p className="text-[10px] leading-relaxed text-ink-muted">
                    初始报告没有保存精确消息范围，基线按最早约 30%
                    的消息推算，仅用于观察方向，不代表原始报告的统计口径。
                  </p>
                ) : null}
                {!activeRelationPoint.comparable ? (
                  <p className="rounded-md border border-warn/40 bg-warn-soft/60 px-3 py-2 text-[10px] leading-relaxed text-warn">
                    该快照的指标版本（v{activeRelationPoint.metricVersion}）与当前口径（v
                    {relationBaselinePoint.metricVersion}
                    ）不同，因此不与基线叠加，也不计算变化方向。
                  </p>
                ) : null}

                <OptionGroup
                  className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3"
                  value={selectedDimension ?? ''}
                >
                  {activeRelationPoint.metrics.map((metric) => {
                    const statusRow = radarStatusByKey.get(metric.key)
                    const baseValue =
                      relationBaselinePoint.metrics.find((item) => item.key === metric.key)
                        ?.value ?? null
                    return (
                      <button
                        key={metric.key}
                        type="button"
                        onClick={() => setSelectedDimension(metric.key)}
                        data-selected={selectedDimension === metric.key}
                        className="option-card flex flex-col gap-2 p-3 text-left"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-[12px] font-medium text-ink">{metric.label}</span>
                          <Badge tone="neutral">{directionLabels[metric.direction]}</Badge>
                        </div>
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="text-xl font-semibold tabular-nums text-ink">
                            {metric.value === null ? '—' : metric.value}
                          </span>
                          <span className="text-[11px] text-ink-muted">
                            {metric.value === null ? '证据不足' : '%'}
                          </span>
                          <span className="text-[10px] text-ink-muted">
                            基线 {baseValue === null ? '不足' : `${baseValue}%`}
                          </span>
                        </div>
                        <p className="line-clamp-2 text-[11px] leading-relaxed text-ink-muted">
                          {metric.explanation}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[10px] text-ink-muted">
                          <span>
                            {metricConfidenceLabels[metric.confidence]} · 证据{' '}
                            {metric.evidence.length} 条 · 样本 {metric.sample.textMessages} 条
                          </span>
                          <span className="text-accent">详情与证据</span>
                        </div>
                        {statusRow ? (
                          <span className="text-[10px] text-ink-muted">
                            最近阶段报告结论：{dimensionStatusLabels[statusRow.status]}
                          </span>
                        ) : null}
                      </button>
                    )
                  })}
                </OptionGroup>

                <div className="flex flex-col gap-1.5">
                  <h4 className="text-[12px] font-medium text-ink">历史阶段趋势</h4>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[560px] text-left text-[11px]">
                      <thead className="text-ink-muted">
                        <tr className="border-b border-line">
                          <th className="py-1.5 pr-3 font-medium">阶段</th>
                          {relationAxes.map((axis) => (
                            <th key={axis.key} className="py-1.5 pr-3 font-medium">
                              {axis.shortLabel}
                            </th>
                          ))}
                          <th className="py-1.5 font-medium">来源</th>
                        </tr>
                      </thead>
                      <tbody>
                        {relationHistory.map((point) => (
                          <tr
                            key={point.id}
                            className={`border-b border-line/60 last:border-0 ${
                              point.id === activeRelationPoint.id ? 'bg-accent-soft/40' : ''
                            }`}
                          >
                            <td className="py-1.5 pr-3">
                              <button
                                type="button"
                                className="text-left text-ink hover:text-accent"
                                onClick={() => setSelectedPointId(point.id)}
                              >
                                {point.label}
                              </button>
                            </td>
                            {relationAxes.map((axis) => {
                              const value =
                                point.metrics.find((metric) => metric.key === axis.key)?.value ??
                                null
                              return (
                                <td
                                  key={axis.key}
                                  className="py-1.5 pr-3 tabular-nums text-ink-muted"
                                >
                                  {value === null ? '—' : `${value}%`}
                                </td>
                              )
                            })}
                            <td className="py-1.5 text-ink-muted">
                              {point.source === 'saved'
                                ? '已保存'
                                : point.source === 'derived'
                                  ? '回溯计算'
                                  : '实时'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-[10px] text-ink-muted">
                    每个已完成阶段都会保存一份六维快照；旧阶段不会因为新阶段出现而被覆盖。表格中的「—」表示该维度证据不足。
                  </p>
                </div>
              </>
            ) : (
              <EmptyState
                icon="analysis"
                title="还没有可用的六维数据"
                description="完成首次分析后生成初始基线，雷达图按真实消息计算。"
              />
            )}
            <p className="text-[11px] leading-relaxed text-ink-muted">
              指标口径：主动性 = 对方发起对话段占比；频率 = 有消息天数占比；情绪 / 冲突 / 需求 =
              相关信号消息占比；关心回应 = 24 小时内回应率。
              冲突强度高不代表关系差，频率下降也不等于关系恶化。
            </p>
          </Card>
        </div>
      ) : null}

      {tab === 'stages' ? (
        <div
          {...tabPanelProps('archive-detail', 'timeline')}
          className="flex flex-col gap-3 animate-fade-in"
        >
          <Card className="flex flex-col gap-3 p-5">
            <SectionHeading
              level={3}
              title="关系事件与变化时间线"
              description="阶段事件与从真实消息聚合的事件。"
            />
            {timelineTypes.length > 0 ? (
              <OptionGroup
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label="事件类型筛选"
                value={timelineFilter}
              >
                <ChoiceChip
                  pressed={timelineFilter === 'all'}
                  onClick={() => setTimelineFilter('all')}
                  className="h-7 px-2.5 text-[11px]"
                >
                  全部（{timelineEvents.length}）
                </ChoiceChip>
                {timelineTypes.map((type) => (
                  <ChoiceChip
                    key={type}
                    pressed={timelineFilter === type}
                    onClick={() => setTimelineFilter(type)}
                    className="h-7 px-2.5 text-[11px]"
                  >
                    {timelineTypeLabels[type]}
                  </ChoiceChip>
                ))}
              </OptionGroup>
            ) : null}
            {filteredTimeline.length === 0 ? (
              <EmptyState
                icon="analysis"
                title="还没有识别到可回查的关系事件"
                description={
                  timelineEvents.length === 0
                    ? `已读取 ${messages.length.toLocaleString('zh-CN')} 条消息，但对话密度、情绪、需求和冲突信号还不足以形成事件。导入更多记录或完成阶段分析后会自动补充；这里不会生成虚构事件。`
                    : '当前筛选类型下没有事件，可以切换到「全部」查看其他类型。'
                }
              />
            ) : (
              <ol className="report-timeline flex flex-col gap-6 border-l border-line pl-4">
                {filteredTimeline.map((event: TimelineEvent) => (
                  <li key={event.id} className="relative flex flex-col gap-1.5">
                    <span
                      className={`timeline-node absolute -left-[21px] top-1.5 size-2 rounded-full ${
                        event.impact === 'positive'
                          ? 'bg-success'
                          : event.impact === 'negative'
                            ? 'bg-danger'
                            : 'bg-accent'
                      }`}
                      aria-hidden="true"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] tabular-nums text-ink-muted">
                        {event.timeLabel}
                      </span>
                      <Badge tone="neutral">{timelineTypeLabels[event.type]}</Badge>
                      {event.important ? <Badge tone="accent">重要转折</Badge> : null}
                      <span
                        className={`text-[13px] font-medium ${
                          event.impact === 'negative' ? 'text-danger' : 'text-ink'
                        }`}
                      >
                        {event.title}
                      </span>
                      <span className="text-[10px] text-ink-muted">
                        {event.source === 'rule'
                          ? '规则识别'
                          : event.source === 'stage'
                            ? `阶段 ${event.stageIndex ?? ''}`
                            : '初始基线'}
                      </span>
                    </div>
                    <p className="text-sm leading-6 text-ink-soft">{event.summary}</p>
                    {event.changeNote ? (
                      <p className="text-xs leading-relaxed text-ink-muted">{event.changeNote}</p>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-3">
                      <EvidenceButton
                        ids={event.evidenceIds}
                        onClick={() => openEvidence(event.evidenceIds)}
                        label={event.source === 'rule' ? '查看事件证据' : '查看报告证据'}
                      />
                      <span className="text-[10px] text-ink-muted">
                        {event.confidence === 'high'
                          ? '较可信'
                          : event.confidence === 'low'
                            ? '可信度较低'
                            : '一般可信'}{' '}
                        · {timelineImpactLabels[event.impact]}
                      </span>
                      {event.reportId && event.stageId ? (
                        <button
                          type="button"
                          className="text-[11px] text-accent hover:underline"
                          onClick={() => {
                            const stage = stages.find((item) => item.id === event.stageId)
                            if (stage) openStageReport(stage)
                          }}
                        >
                          查看关联阶段报告
                        </button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ol>
            )}
            <p className="text-[11px] leading-relaxed text-ink-muted">
              规则事件由固定关键词与节奏阈值从聊天记录聚合，不调用模型；阶段事件来自已保存报告。两类事件都保留可回查的消息
              ID， 后续出现新证据时旧判断可能被修正。
            </p>
          </Card>
        </div>
      ) : null}

      {tab === 'overview' ? (
        <div
          {...tabPanelProps('archive-detail', 'mismatch')}
          className="flex flex-col gap-3 animate-fade-in"
        >
          <Card className="flex flex-col gap-4 p-5">
            <SectionHeading
              level={3}
              title="双方需求与表达错位"
              description="按需求与表达分组，保留事实、推测与证据不足标记。"
            />
            {mismatch.needs.length === 0 && mismatch.expressions.length === 0 ? (
              <EmptyState
                icon="chat"
                title="暂时没有足够证据分析需求错位"
                description="完成报告或阶段分析后显示在这里。"
              />
            ) : (
              <>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-ink-muted">
                  <span>需求与期待 {mismatch.needs.length} 条</span>
                  <span>表达与回应 {mismatch.expressions.length} 条</span>
                </div>
                <div className="grid gap-3 lg:grid-cols-2">
                  {[
                    { key: 'needs', title: '一方的需求与期待', items: mismatch.needs },
                    {
                      key: 'expressions',
                      title: '另一方的表达与回应',
                      items: mismatch.expressions,
                    },
                  ].map((column) => (
                    <div
                      key={column.key}
                      className="flex flex-col gap-2 rounded-lg border border-line bg-surface-muted/30 p-3"
                    >
                      <h4 className="text-[12px] font-semibold text-ink">{column.title}</h4>
                      {column.items.length === 0 ? (
                        <p className="text-[11px] text-ink-muted">暂无带证据的条目。</p>
                      ) : (
                        <ul className="flex flex-col divide-y divide-line/70">
                          {column.items.map((claim) => (
                            <li
                              key={claim.key}
                              className="flex flex-col gap-1.5 py-2 first:pt-0 last:pb-0"
                            >
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge tone={judgementTone(claim.judgement)}>
                                  {judgementLabels[
                                    claim.judgement as keyof typeof judgementLabels
                                  ] ?? '推测'}
                                </Badge>
                                <span className="text-[10px] text-ink-muted">
                                  {claim.source} · {claim.title}
                                </span>
                              </div>
                              <p className="text-[12px] leading-relaxed text-ink-soft">
                                {claim.detail}
                              </p>
                              <EvidenceButton
                                ids={claim.evidenceIds}
                                onClick={() => openEvidence(claim.evidenceIds)}
                              />
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
                {mismatch.suggestions.length > 0 ? (
                  <div className="rounded-lg border border-accent-line/60 bg-accent-soft/50 p-3">
                    <h4 className="text-[12px] font-semibold text-ink">可以尝试的沟通方式</h4>
                    <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 text-[11px] leading-relaxed text-ink-soft">
                      {mismatch.suggestions.map((suggestion, index) => (
                        <li key={index}>{suggestion}</li>
                      ))}
                    </ul>
                    <p className="mt-1 text-[10px] text-ink-muted">
                      来自已保存的阶段报告建议，不重复展示报告全文。
                    </p>
                  </div>
                ) : null}
              </>
            )}
            <p className="text-[11px] leading-relaxed text-ink-muted">
              「事实」表示聊天中可以直接看到；「推测」是基于多条证据的判断；「证据不足」表示暂时无法确认。一次事件不会被扩大成稳定的关系结论。
            </p>
          </Card>
        </div>
      ) : null}

      {tab === 'style' ? (
        <div
          {...tabPanelProps('archive-detail', 'style')}
          className="flex flex-col gap-3 animate-fade-in"
        >
          <StylePanel
            contact={contact}
            messages={messages}
            baseline={archive?.baseline ?? null}
            stages={completedStages}
          />
        </div>
      ) : null}

      {tab === 'stages' ? (
        <div
          {...tabPanelProps('archive-detail', 'stages')}
          className="flex flex-col gap-4 animate-fade-in"
        >
          <Card className="flex flex-col gap-2 p-5">
            <h3 className="text-sm font-semibold text-ink">阶段记录</h3>
            {baselineReport ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-muted/40 px-3 py-2">
                <span className="text-[12px] font-medium text-ink">初始分析报告</span>
                <Badge tone="neutral">初始基线</Badge>
                <span className="text-[11px] text-ink-muted">
                  {formatTime(archive.baselineAt)} ·{' '}
                  {baseline.analyzedMessages.toLocaleString('zh-CN')} 条消息
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto"
                  onClick={() =>
                    isReportContent(baselineReport.content)
                      ? openReportContent(baselineReport.content, baselineReport.title, {
                          id: baselineReport.id,
                          title: baselineReport.title,
                          kind: 'stage',
                          createdAt: baselineReport.createdAt,
                          contactId: baselineReport.contactId,
                          content: baselineReport.content,
                        })
                      : toast.show({ title: '初始报告内容暂时无法展示', tone: 'warn' })
                  }
                >
                  查看初始报告
                </Button>
              </div>
            ) : (
              <p className="text-[11px] leading-relaxed text-ink-muted">
                初始基线已保存，但初始报告未关联；如果历史报告中仍有该报告，可在下方列表打开。
              </p>
            )}
            {stages.length === 0 ? (
              <p className="text-[12px] text-ink-muted">
                还没有阶段记录。归档首次报告后，每次新增分析都会保留在这里。
              </p>
            ) : (
              <ul className="flex flex-col divide-y divide-line/70">
                {stages.map((stage) => (
                  <li
                    key={stage.id}
                    className="flex flex-wrap items-center gap-2 py-2 first:pt-0 last:pb-0"
                  >
                    <span className="text-[12px] tabular-nums text-ink-muted">
                      阶段 {stage.stageIndex}
                    </span>
                    <Badge tone={levelTone[stage.changeLevel] ?? 'neutral'} dot>
                      {changeLevelLabels[stage.changeLevel]}
                    </Badge>
                    {stage.status !== 'completed' ? (
                      <Badge tone={stage.status === 'failed' ? 'danger' : 'warn'}>
                        {stage.status === 'failed' ? '分析失败' : '待恢复'}
                      </Badge>
                    ) : (
                      <Badge tone="success">已完成</Badge>
                    )}
                    <span className="text-[11px] text-ink-muted">
                      {formatTime(stage.rangeStart)} 至 {formatTime(stage.rangeEnd)} ·{' '}
                      {stage.messageCount} 条
                      {stage.duplicateCount > 0 ? ` · 去重 ${stage.duplicateCount} 条` : ''}
                    </span>
                    {stage.reportId || isReportContent(stage.reportContent) ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="ml-auto"
                        onClick={() => openStageReport(stage)}
                      >
                        查看阶段报告
                      </Button>
                    ) : (
                      <span className="ml-auto text-[10px] text-ink-muted">轻量记录</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {stageReports.length === 1 ? (
              <p className="text-[11px] text-ink-muted">
                长期整合至少需要 2 份阶段报告，当前还差 1 份。
              </p>
            ) : null}
          </Card>

          {unfinishedStages.length > 0 ? (
            <Card className="flex flex-col gap-2 p-5">
              <h3 className="text-sm font-semibold text-ink">未完成批次</h3>
              <p className="text-[11px] leading-relaxed text-ink-muted">
                每个批次独立保留状态与结果：旧批次失败不会影响新批次，也不会把旧批次错误标记为成功。
                已有模型结果时恢复不会再调用模型。
              </p>
              <ul className="flex flex-col divide-y divide-line/70">
                {unfinishedStages.map((stage) => {
                  const hasResult = persistedResultOf(stage) !== null
                  const isRetrying = retryingStageId === stage.id
                  return (
                    <li key={stage.id} className="flex flex-col gap-1.5 py-2 first:pt-0 last:pb-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[12px] tabular-nums text-ink-muted">
                          阶段 {stage.stageIndex}
                        </span>
                        <Badge tone={stage.status === 'failed' ? 'danger' : 'warn'}>
                          {stage.status === 'failed' ? '分析失败' : '待恢复'}
                        </Badge>
                        {hasResult ? (
                          <Badge tone="accent">已有可复用结果</Badge>
                        ) : (
                          <Badge tone="neutral">可以重试</Badge>
                        )}
                        <span className="text-[11px] text-ink-muted">
                          {stage.messageCount} 条消息
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          className="ml-auto"
                          disabled={Boolean(retryingStageId) || (!hasResult && !retryConsent)}
                          onClick={() => void handleRetryStage(stage)}
                        >
                          {isRetrying ? '正在恢复…' : hasResult ? '恢复并完成' : '重试分析'}
                        </Button>
                      </div>
                      {stage.lastError ? (
                        <p className="text-[10px] leading-relaxed text-danger">
                          上次错误：{stage.lastError}
                        </p>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
              {unfinishedStages.some((stage) => persistedResultOf(stage) === null) ? (
                <label className="flex items-start gap-2 text-[11px] leading-relaxed text-ink-soft">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={retryConsent}
                    onChange={(event) => setRetryConsent(event.target.checked)}
                    disabled={Boolean(retryingStageId)}
                  />
                  我同意把没有已保存结果的批次消息重新发送给所选模型；已有结果的批次不会再次调用模型。
                </label>
              ) : null}
            </Card>
          ) : null}

          <Card className="flex flex-col gap-2 p-5">
            <h3 className="text-sm font-semibold text-ink">分析报告</h3>
            {reports.length === 0 ? (
              <p className="text-[12px] text-ink-muted">还没有分析报告。</p>
            ) : (
              <ul className="flex flex-col divide-y divide-line/70">
                {reports.map((report) => (
                  <li
                    key={report.id}
                    className="flex flex-wrap items-center gap-2 py-2 first:pt-0 last:pb-0"
                  >
                    <span className="min-w-0 flex-1 truncate text-[12px] text-ink">
                      {report.title}
                    </span>
                    <Badge
                      tone={
                        report.reportKind === 'integrated'
                          ? 'accent'
                          : report.id === archive.baselineReportId
                            ? 'success'
                            : 'neutral'
                      }
                    >
                      {report.reportKind === 'integrated'
                        ? '长期整合'
                        : report.id === archive.baselineReportId
                          ? '初始报告'
                          : '阶段报告'}
                    </Badge>
                    <span className="text-[10px] text-ink-muted">
                      {formatTime(report.createdAt)}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        isReportContent(report.content)
                          ? openReportContent(report.content, report.title, {
                              id: report.id,
                              title: report.title,
                              kind: report.reportKind === 'integrated' ? 'integrated' : 'stage',
                              createdAt: report.createdAt,
                              contactId: report.contactId,
                              content: report.content,
                            })
                          : toast.show({ title: '这份报告内容无法展示', tone: 'warn' })
                      }
                    >
                      查看
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {orphanReports.length > 0 ? (
            <Card className="flex flex-col gap-2 p-5">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-ink">历史未关联报告</h3>
                <Badge tone="neutral">{orphanReports.length} 份</Badge>
              </div>
              <p className="text-[11px] leading-relaxed text-ink-muted">
                这些报告已经保存在云端，但旧版本没有记录批次 ID
                与完整消息清单，无法可靠判断属于哪个阶段。
                它们会原样保留，不计入阶段变化统计，也不会被强行关联。
              </p>
              <ul className="flex flex-col divide-y divide-line/70">
                {orphanReports.map((report) => {
                  const evidenceIds = evidenceIdsOfReport(report.content)
                  const candidates = completedStages.filter(
                    (stage) =>
                      !stage.reportId &&
                      evidenceIds.length > 0 &&
                      evidenceIds.every((id) => stage.messageIds.includes(id)),
                  )
                  return (
                    <li key={report.id} className="flex flex-col gap-1.5 py-2 first:pt-0 last:pb-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-[12px] text-ink">
                          {report.title}
                        </span>
                        <Badge tone="neutral">历史未关联</Badge>
                        <span className="text-[10px] text-ink-muted">
                          {formatTime(report.createdAt)}
                        </span>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            isReportContent(report.content)
                              ? openReportContent(report.content, report.title, {
                                  id: report.id,
                                  title: report.title,
                                  kind:
                                    report.reportKind === 'integrated' ? 'integrated' : 'history',
                                  createdAt: report.createdAt,
                                  contactId: contact.id,
                                  content: report.content,
                                })
                              : setRawReport({ title: report.title, content: report.content })
                          }
                        >
                          查看
                        </Button>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <EvidenceButton
                          ids={evidenceIds}
                          onClick={() => openEvidence(evidenceIds)}
                          label="查看报告证据"
                        />
                        {candidates.length > 0 ? (
                          candidates.map((stage) => (
                            <Button
                              key={stage.id}
                              size="sm"
                              variant="secondary"
                              disabled={linkingReportId !== null}
                              onClick={() => void handleLinkOrphan(report, stage)}
                            >
                              {linkingReportId === report.id
                                ? '正在关联…'
                                : `证据匹配，关联到阶段 ${stage.stageIndex}`}
                            </Button>
                          ))
                        ) : (
                          <span className="text-[10px] text-ink-muted">
                            没有证据完全匹配的阶段，保持为历史未关联报告。
                          </span>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </Card>
          ) : null}

          {stageReports.length >= 2 ? (
            <Card className="flex flex-col gap-2 p-5">
              <h3 className="text-sm font-semibold text-ink">整合长期报告</h3>
              <p className="text-[11px] leading-relaxed text-ink-muted">
                把 {stageReports.length}{' '}
                份阶段报告整合为一份长期关系报告。只读取报告结论与证据索引，不重新发送全部原始聊天记录；历史报告保持不变。
              </p>
              {orphanReports.length > 0 ? (
                <p className="rounded-md border border-warn/25 bg-warn-soft px-3 py-2 text-[11px] leading-relaxed text-warn">
                  另有 {orphanReports.length}{' '}
                  份历史未关联报告未纳入本次整合：它们缺少可验证的阶段与消息清单，
                  强行纳入会让长期趋势失真。它们仍保存在「历史未关联报告」中。
                </p>
              ) : null}
              <label className="flex items-start gap-2 text-[12px] leading-relaxed text-ink-soft">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={integrateConsent}
                  onChange={(event) => setIntegrateConsent(event.target.checked)}
                  disabled={integrating}
                />
                我同意把已保存的阶段报告摘要发送给所选模型，用于生成长期整合报告。
              </label>
              <Button
                size="md"
                variant="secondary"
                className="self-start"
                disabled={integrating || !integrateConsent || !selection}
                onClick={() => void handleIntegrate()}
              >
                {integrating ? '正在整合…' : '整合长期报告'}
              </Button>
            </Card>
          ) : null}
        </div>
      ) : null}

      {tab === 'feedback' ? (
        <div
          {...tabPanelProps('archive-detail', 'feedback')}
          className="flex flex-col gap-3 animate-fade-in"
        >
          <FeedbackPanel contactId={contact.id} contact={contact} stages={stages} />
        </div>
      ) : null}

      <Dialog
        open={activeDimension !== null}
        onClose={() => setSelectedDimension(null)}
        title={
          activeDimension
            ? `${activeDimension.label} · ${activeRelationPoint?.label ?? '维度详情'}`
            : '维度详情'
        }
        size="md"
      >
        {activeDimension ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <p className="text-[12px] leading-relaxed text-ink-soft">
                {activeDimension.definition}
              </p>
              <p className="text-[10px] text-ink-muted">统计口径：{activeDimension.basis}</p>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-md border border-line px-3 py-2">
                <p className="text-[10px] text-ink-muted">初始基线</p>
                <p className="mt-0.5 text-lg font-semibold tabular-nums text-ink">
                  {activeBaselineDimension?.value === null ||
                  activeBaselineDimension?.value === undefined
                    ? '—'
                    : `${activeBaselineDimension.value}%`}
                </p>
                <p className="text-[10px] text-ink-muted">
                  {activeBaselineDimension?.detail ?? '基线没有可对应该维度的消息证据'}
                </p>
              </div>
              <div className="rounded-md border border-line px-3 py-2">
                <p className="text-[10px] text-ink-muted">
                  {activeRelationPoint?.label ?? '当前阶段'} ·{' '}
                  {activeRelationPoint?.source === 'saved'
                    ? '已保存快照'
                    : activeRelationPoint?.source === 'derived'
                      ? '按消息回溯计算'
                      : '实时计算'}
                </p>
                <p className="mt-0.5 text-lg font-semibold tabular-nums text-ink">
                  {activeDimension.value === null ? '—' : `${activeDimension.value}%`}
                </p>
                <p className="text-[10px] text-ink-muted">{activeDimension.detail}</p>
              </div>
            </div>

            <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="neutral">{directionLabels[activeDimension.direction]}</Badge>
                <span className="text-[10px] text-ink-muted">
                  {metricConfidenceLabels[activeDimension.confidence]} · 当前窗口样本{' '}
                  {activeDimension.sample.textMessages} 条文本消息
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-ink-soft">
                {activeDimension.explanation}
              </p>
              <p className="mt-1 text-[10px] leading-relaxed text-ink-muted">
                行为强度只表示相关表达出现的广度，不代表关系好坏；证据不足时不会补成 0。
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-[12px] font-semibold text-ink">真实聊天证据</h4>
                <EvidenceButton
                  ids={activeDimension.evidence.map((item) => item.messageId)}
                  onClick={() =>
                    openEvidence(activeDimension.evidence.map((item) => item.messageId))
                  }
                />
              </div>
              {activeDimension.evidence.length === 0 ? (
                <p className="text-[11px] leading-relaxed text-ink-muted">
                  该维度在当前窗口没有匹配到可回查的消息；这不等于关系变差，只表示缺少此类表达的证据。
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-line/70">
                  {activeDimension.evidence.map((item) => (
                    <li
                      key={item.messageId}
                      className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-[10px] text-ink-muted">
                        <span className="tabular-nums">{item.timeLabel}</span>
                        <span>{item.sender}</span>
                      </div>
                      <p className="text-[11px] leading-relaxed text-ink-soft">{item.text}</p>
                    </li>
                  ))}
                </ul>
              )}
              {baseline.evidenceIds.length > 0 ? (
                <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2">
                  <p className="text-[10px] leading-relaxed text-ink-muted">
                    初始报告整体证据（报告未拆分到单一维度，不能当作本维度专属证据）
                  </p>
                  <EvidenceButton
                    ids={baseline.evidenceIds}
                    onClick={() => openEvidence(baseline.evidenceIds)}
                    label="查看初始报告整体证据"
                  />
                </div>
              ) : null}
              {selectedDimension && radarStatusByKey.get(selectedDimension)?.evidenceIds.length ? (
                <div className="rounded-md border border-line bg-surface-muted/40 px-3 py-2">
                  <p className="text-[10px] leading-relaxed text-ink-muted">
                    阶段报告维度证据（来自已保存的变化检测结果）
                  </p>
                  <EvidenceButton
                    ids={radarStatusByKey.get(selectedDimension)?.evidenceIds ?? []}
                    onClick={() =>
                      openEvidence(radarStatusByKey.get(selectedDimension)?.evidenceIds ?? [])
                    }
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={viewing !== null}
        onClose={() => {
          setViewing(null)
          setViewingExport(null)
        }}
        title={viewingTitle}
        size="lg"
      >
        {viewing ? (
          <div className="flex flex-col gap-3">
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="secondary"
                disabled={!viewingExport?.content}
                onClick={() => viewingExport && setExportingReport([viewingExport])}
              >
                导出报告
              </Button>
            </div>
            <CloudReportView
              content={viewing}
              ownerId={contact.id}
              // 身份区头像只取该联系人自身地址，不做同名或跨平台匹配。
              identity={{
                name: contact.displayName,
                avatarUrl: contact.avatarUrl,
                platform: contact.source,
                isGroup: contact.kind === 'group',
              }}
              onViewEvidence={(ids) => {
                setViewing(null)
                setViewingExport(null)
                openEvidence(ids)
              }}
            />
          </div>
        ) : null}
      </Dialog>
      <ReportExportDialog
        key={exportingReport?.map((item) => item.id).join(',') ?? 'closed'}
        open={exportingReport !== null}
        onClose={() => setExportingReport(null)}
        contact={contact}
        reports={exportingReport ?? []}
      />

      <Dialog
        open={rawReport !== null}
        onClose={() => setRawReport(null)}
        title={rawReport?.title ?? '历史报告'}
        size="lg"
      >
        <div className="flex flex-col gap-2">
          <p className="text-[11px] leading-relaxed text-ink-muted">
            这份旧报告的结构与新版不同，已原样保留。下面展示其保存内容，不会重新分析或修改原始报告。
          </p>
          <pre className="max-h-[60vh] overflow-auto rounded-md border border-line bg-surface-muted p-3 text-[10px] leading-relaxed text-ink-soft">
            {JSON.stringify(rawReport?.content ?? null, null, 2)}
          </pre>
        </div>
      </Dialog>

      <EvidenceDialog
        open={evidence !== null}
        ids={evidence ?? []}
        contact={contact}
        onClose={() => setEvidence(null)}
      />
    </div>
  )
}
