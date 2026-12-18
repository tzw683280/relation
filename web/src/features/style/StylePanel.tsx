import { useCallback, useEffect, useMemo, useState } from 'react'

import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { ModelSelect, ThinkingLevelSelect } from '@/features/analysis/AnalysisUi'
import { resolveSelection, useModelOptions } from '@/features/analysis/models'
import { useThinkingLevel } from '@/features/analysis/thinking-preference'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { EvidenceDialog } from '@/features/evidence/EvidenceDialog'
import type { CloudContactOverview } from '@/features/import/cloud'
import { analyzeStyleBatch } from '@/features/style/ai'
import { computeStyleMetrics } from '@/features/style/metrics'
import {
  computeStyleComparison,
  STYLE_DIMENSION_DEFINITIONS,
  type StyleCompareKey,
  type StyleComparison,
} from '@/features/style/compare'
import { collectStyleHistory, type StyleHistoryPoint } from '@/features/archive/snapshots'
import { metricConfidenceLabels } from '@/features/archive/metrics'
import { DimensionRadar, type RadarSeries } from '@/features/archive/DimensionRadar'
import type { ArchiveBaseline, ArchiveStageRecord } from '@/features/archive/types'
import { LegacyMigrationCard } from '@/features/legacy/LegacyMigrationCard'
import { loadStyle, loadStyleCoverage, saveStyle } from '@/features/style/cloud'
import {
  chunkStyleMessages,
  MAX_STYLE_BATCHES_PER_RUN,
  mergeStyleProfile,
} from '@/features/style/prompt'
import {
  styleBasisLabels,
  styleConfidenceLabels,
  type ContactStyleRecord,
  type LegacyStyleRecord,
  type StyleProfile,
  type StyleTrait,
  type StyleVersionRecord,
} from '@/features/style/types'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { useToast } from '@/components/ui/Toast'
import { ContactAvatar } from '@/components/common/ContactAvatar'

function formatDate(value: string | number | null): string {
  if (value === null) return '时间未知'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const pad = (item: number) => String(item).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function TraitList({
  title,
  hint,
  traits,
  onEvidence,
}: {
  title: string
  hint: string
  traits: StyleTrait[]
  onEvidence: (ids: string[]) => void
}) {
  if (traits.length === 0) return null
  return (
    <div className="flex flex-col gap-2 rounded-md border border-line px-3 py-2.5">
      <div className="flex flex-col gap-0.5">
        <p className="text-[12px] font-medium text-ink">{title}</p>
        <p className="text-[10px] text-ink-muted">{hint}</p>
      </div>
      <ul className="flex flex-col gap-2">
        {traits.map((trait) => (
          <li key={trait.text} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={trait.basis === 'observed' ? 'success' : 'outline'}>
                {styleBasisLabels[trait.basis]}
              </Badge>
              <Badge tone="neutral">{styleConfidenceLabels[trait.confidence]}</Badge>
              {trait.frequency ? (
                <span className="text-[10px] text-ink-muted">{trait.frequency}</span>
              ) : null}
              {trait.scenario ? (
                <span className="text-[10px] text-ink-muted">· {trait.scenario}</span>
              ) : null}
              {trait.updatedAt ? (
                <span className="text-[10px] text-ink-muted">
                  · 更新于 {formatDate(trait.updatedAt)}
                </span>
              ) : null}
            </div>
            <p className="text-[12px] leading-relaxed text-ink-soft">{trait.text}</p>
            {trait.evidenceIds.length > 0 ? (
              <button
                type="button"
                onClick={() => onEvidence(trait.evidenceIds)}
                className="self-start text-[11px] text-accent hover:underline"
              >
                查看代表消息（{trait.evidenceIds.length}）
              </button>
            ) : (
              <span className="text-[10px] text-ink-muted">暂无可回查的原始消息</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

function StabilityList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null
  return (
    <div className="rounded-md border border-line px-3 py-2">
      <p className="text-[11px] font-medium text-ink-soft">{title}</p>
      <ul className="mt-1 flex flex-col gap-0.5">
        {items.map((item) => (
          <li key={item} className="text-[11px] leading-relaxed text-ink-muted">
            {item}
          </li>
        ))}
      </ul>
    </div>
  )
}

function ProfileView({
  profile,
  onEvidence,
}: {
  profile: StyleProfile
  onEvidence: (ids: string[]) => void
}) {
  return (
    <div className="flex flex-col gap-3">
      {profile.summary ? (
        <p className="text-[13px] leading-relaxed text-ink-soft">{profile.summary}</p>
      ) : null}
      <div className="grid gap-3 lg:grid-cols-2">
        <TraitList
          title="语言习惯"
          hint="常用词语、口头禅、句长、语言节奏、标点与表情使用"
          traits={profile.language}
          onEvidence={onEvidence}
        />
        <TraitList
          title="沟通风格"
          hint="日常表达、幽默、关心他人、情绪表达、主动开启话题与回应习惯"
          traits={profile.communication}
          onEvidence={onEvidence}
        />
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <StabilityList title="长期稳定特征" items={profile.stability.stable} />
        <StabilityList title="特定情境下的表现" items={profile.stability.situational} />
        <StabilityList title="出现频率较高" items={profile.stability.frequent} />
        <StabilityList title="证据不足，暂不下结论" items={profile.stability.insufficient} />
      </div>
      {profile.unknown.length > 0 ? (
        <p className="text-[11px] leading-relaxed text-ink-muted">
          记录不足以判断：{profile.unknown.join('；')}
        </p>
      ) : null}
    </div>
  )
}

function isStyleProfileShape(value: Record<string, unknown>): boolean {
  return (
    value.version === 1 &&
    Array.isArray(value.language) &&
    Array.isArray(value.communication) &&
    Boolean(value.stability) &&
    typeof value.stability === 'object'
  )
}

/** 旧版本地 Persona 档案：只读展示，不覆盖新版风格档案。 */
function LegacyProfilesCard({
  records,
  onEvidence,
}: {
  records: LegacyStyleRecord[]
  onEvidence: (ids: string[]) => void
}) {
  if (records.length === 0) return null
  return (
    <Card className="flex flex-col gap-3 p-5">
      <SectionHeading
        level={3}
        title="旧版本地人物档案（已迁移）"
        description="从旧版 Persona 迁移并原样保存。它们不会覆盖新版风格档案，也不会被当作真实聊天证据。"
      />
      <ul className="flex flex-col gap-3">
        {records.map((record) => {
          const compatible = isStyleProfileShape(record.profile)
          const sampleIds = Array.isArray(record.source.sampleMessageIds)
            ? record.source.sampleMessageIds.filter(
                (item): item is string => typeof item === 'string',
              )
            : []
          return (
            <li
              key={record.id}
              className="flex flex-col gap-2 rounded-md border border-line px-3 py-2.5"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] font-medium text-ink">{record.contactName}</span>
                <Badge tone="neutral">旧版档案</Badge>
                <span className="text-[10px] text-ink-muted">
                  旧档案更新于 {formatDate(record.legacyUpdatedAt)} · 迁移于{' '}
                  {formatDate(record.importedAt)}
                </span>
              </div>
              {compatible ? (
                <ProfileView
                  profile={record.profile as unknown as StyleProfile}
                  onEvidence={onEvidence}
                />
              ) : (
                <div className="flex flex-col gap-1.5">
                  <p className="text-[11px] leading-relaxed text-ink-muted">
                    旧档案结构与新版不同，已原样保存在云端，不自动改写成新版特征。
                  </p>
                  <details className="text-[11px] text-ink-soft">
                    <summary className="cursor-pointer text-accent">查看原始字段</summary>
                    <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-surface-muted p-2 text-[10px] leading-relaxed text-ink-muted">
                      {JSON.stringify(record.profile, null, 2)}
                    </pre>
                  </details>
                </div>
              )}
              {sampleIds.length > 0 ? (
                <button
                  type="button"
                  onClick={() => onEvidence(sampleIds)}
                  className="self-start text-[11px] text-accent hover:underline"
                >
                  查看旧档案代表性消息（{sampleIds.length}）
                </button>
              ) : (
                <span className="text-[10px] text-ink-muted">旧档案没有可回查的代表性消息。</span>
              )}
            </li>
          )
        })}
      </ul>
    </Card>
  )
}

/**
 * 人物表达风格档案：从真实聊天记录归纳「这个人通常怎样表达」。
 * 首次建档按消息边界分批处理；后续只分析新增消息，历史版本与覆盖范围都保存在云端。
 */
export function StylePanel({
  contact,
  messages,
  baseline = null,
  stages = [],
}: {
  contact: CloudContactOverview
  messages: AnalysisSourceMessage[]
  baseline?: ArchiveBaseline | null
  stages?: ArchiveStageRecord[]
}) {
  const token = requireToken()
  const user = useAuthStore((state) => state.user)
  const toast = useToast()
  const { options, selection, setSelection } = useModelOptions()
  const [thinkingLevel, setThinkingLevel] = useThinkingLevel(user?.id)

  const [record, setRecord] = useState<ContactStyleRecord | null>(null)
  const [versions, setVersions] = useState<StyleVersionRecord[]>([])
  const [legacyProfiles, setLegacyProfiles] = useState<LegacyStyleRecord[]>([])
  const [covered, setCovered] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [consent, setConsent] = useState(false)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [evidence, setEvidence] = useState<string[] | null>(null)
  const [selectedStylePointId, setSelectedStylePointId] = useState<string | null>(null)
  const [activeStyleDimension, setActiveStyleDimension] = useState<StyleCompareKey | null>(null)

  // 双方表达风格按真实发送者拆分；有档案时展示基线与各阶段的历史版本。
  const styleHistory = useMemo<StyleHistoryPoint[]>(() => {
    if (baseline) return collectStyleHistory(messages, baseline, stages, contact.id)
    const comparison = computeStyleComparison(messages, {
      label: '当前累计（实时计算）',
      derived: true,
    })
    return [
      {
        id: 'style-live',
        label: '当前累计（实时计算）',
        at: comparison.self.sample.lastAt,
        source: 'live',
        metricVersion: 1,
        comparable: true,
        stageId: null,
        contactId: contact.id,
        comparison,
      },
    ]
  }, [baseline, contact.id, messages, stages])

  const activeStylePoint = useMemo(() => {
    if (styleHistory.length === 0) return null
    return (
      styleHistory.find((point) => point.id === selectedStylePointId) ??
      styleHistory[styleHistory.length - 1] ??
      null
    )
  }, [selectedStylePointId, styleHistory])

  const styleAxes = useMemo(
    () =>
      STYLE_DIMENSION_DEFINITIONS.map((item) => ({
        key: item.key,
        label: item.label,
        shortLabel: item.shortLabel,
      })),
    [],
  )

  const styleSeries = useMemo<RadarSeries[]>(() => {
    const comparison: StyleComparison | null = activeStylePoint?.comparison ?? null
    if (!comparison) return []
    const valuesOf = (metrics: typeof comparison.self.metrics) =>
      Object.fromEntries(metrics.map((metric) => [metric.key, metric.value]))
    return [
      {
        id: 'self',
        label: '我',
        color: 'var(--color-mist)',
        values: valuesOf(comparison.self.metrics),
      },
      {
        id: 'contact',
        label: contact.displayName,
        color: 'var(--color-lilac)',
        values: valuesOf(comparison.contact.metrics),
      },
    ]
  }, [activeStylePoint, contact.displayName])

  const activeStyleComparison = activeStylePoint?.comparison ?? null
  const activeStyleMetric =
    activeStyleComparison?.contact.metrics.find((metric) => metric.key === activeStyleDimension) ??
    null
  const activeSelfStyleMetric =
    activeStyleComparison?.self.metrics.find((metric) => metric.key === activeStyleDimension) ??
    null

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [style, coverage] = await Promise.all([
        loadStyle(token, contact.id),
        loadStyleCoverage(token, contact.id),
      ])
      setRecord(style.item)
      setVersions(style.versions)
      setLegacyProfiles(style.legacyProfiles)
      setCovered(new Set(coverage))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取人物风格档案失败')
    } finally {
      setLoading(false)
    }
  }, [contact.id, token])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void reload()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [reload])

  const pendingMessages = useMemo(
    () => messages.filter((message) => message.text.trim().length > 0 && !covered.has(message.id)),
    [covered, messages],
  )
  const styleMetrics = useMemo(() => computeStyleMetrics(messages), [messages])
  const allBatches = useMemo(() => chunkStyleMessages(pendingMessages), [pendingMessages])
  const runBatches = allBatches.slice(0, MAX_STYLE_BATCHES_PER_RUN)

  async function handleBuild() {
    if (runBatches.length === 0) return
    setRunning(true)
    setError(null)
    setProgress({ done: 0, total: runBatches.length })
    let profile = record?.profile ?? null
    let coveredIds = new Set(covered)
    let batchesDone = record?.source.batches ?? 0
    let firstAt = record?.source.firstAt ?? null
    let lastAt = record?.source.lastAt ?? null
    try {
      const resolved = await resolveSelection(selection)
      if (!resolved) {
        setError('所选模型不可用，请先在模型管理中确认已保存 API Key 并选择受支持的模型')
        return
      }
      for (let index = 0; index < runBatches.length; index += 1) {
        const batch = runBatches[index]
        if (!batch) continue
        const analyzed = await analyzeStyleBatch({
          scope: { token, contactId: contact.id, context: [batch, profile] },
          resolved,
          thinkingLevel,
          contactName: contact.displayName,
          messages: batch,
          previous: profile,
          batchIndex: index + 1,
          batchCount: runBatches.length,
        })
        profile = mergeStyleProfile(profile, analyzed.result, new Date().toISOString())
        const nextCovered = new Set(coveredIds)
        for (const message of batch) nextCovered.add(message.id)
        const timestamps = [...nextCovered]
          .map((id) => messages.find((message) => message.id === id)?.timestamp ?? null)
          .filter((value): value is number => value !== null)
        firstAt = timestamps.length > 0 ? Math.min(...timestamps) : firstAt
        lastAt = timestamps.length > 0 ? Math.max(...timestamps) : lastAt

        const saved = await saveStyle(token, contact.id, {
          contactName: contact.displayName,
          profile,
          source: {
            analyzedMessages: nextCovered.size,
            firstAt,
            lastAt,
            batches: batchesDone + 1,
            note: '按消息时间顺序连续分批处理，未做随机抽样',
          },
          provider: resolved.config.providerId,
          model: resolved.model,
          coveredMessageIds: batch.map((message) => message.id),
        })
        batchesDone += 1
        coveredIds = nextCovered
        profile = saved.item.profile
        setRecord(saved.item)
        setCovered(nextCovered)
        setProgress({ done: index + 1, total: runBatches.length })
      }
      const latest = await loadStyle(token, contact.id)
      setVersions(latest.versions)
      setConsent(false)
      toast.show({
        title: '人物风格档案已更新',
        description:
          allBatches.length > runBatches.length
            ? `本次处理 ${runBatches.length} 批；还有 ${pendingMessages.length - runBatches.reduce((sum, batch) => sum + batch.length, 0)} 条消息可在下次继续更新。`
            : '已覆盖当前全部未分析消息。',
        tone: 'success',
      })
    } catch (cause) {
      setError(
        cause instanceof Error
          ? `本次风格分析未全部完成：${cause.message} 已成功批次的结果已保存，可安全重试。`
          : '人物风格分析失败，已成功批次的结果已保存。',
      )
    } finally {
      setRunning(false)
      setProgress(null)
    }
  }

  if (loading) {
    return (
      <Card className="flex items-center gap-3 p-5 text-[13px] text-ink-muted">
        <span className="size-4 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
        正在读取人物风格档案…
      </Card>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <Card tone="muted" className="border-danger/30 px-4 py-3">
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        </Card>
      ) : null}

      <LegacyMigrationCard
        mode="persona"
        currentContact={{ id: contact.id, displayName: contact.displayName }}
        onImported={() => void reload()}
      />

      <Card className="flex flex-col gap-4 p-5">
        <SectionHeading
          level={3}
          title="双方表达风格对比"
          description="对比「我」与该联系人的可观察表达行为，不代表人格或感情程度。"
        />
        {activeStylePoint && activeStyleComparison ? (
          <>
            <div className="flex flex-col gap-2">
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label="选择要查看的时期"
              >
                {styleHistory.map((point) => {
                  const active = point.id === activeStylePoint.id
                  return (
                    <button
                      key={point.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedStylePointId(point.id)}
                      className={`h-7 rounded-full border px-2.5 text-[11px] transition-colors ${
                        active
                          ? 'border-accent-line bg-accent-soft text-accent'
                          : 'border-line text-ink-muted hover:text-ink'
                      }`}
                    >
                      {point.label}
                    </button>
                  )
                })}
              </div>
              <p className="text-[11px] text-ink-muted">
                {activeStylePoint.comparison.window.label} · 文本消息{' '}
                {activeStylePoint.comparison.window.textMessages} 条 ·{' '}
                {activeStylePoint.source === 'saved'
                  ? '已保存快照'
                  : activeStylePoint.source === 'derived'
                    ? '按消息回溯计算（未保存快照）'
                    : '实时计算'}
              </p>
            </div>

            <DimensionRadar
              className="mx-auto"
              axes={styleAxes}
              series={styleSeries}
              ariaLabel={`双方表达风格雷达图：我与${contact.displayName}`}
              onSelect={(key) => setActiveStyleDimension(key as StyleCompareKey)}
            />

            {!activeStylePoint.comparable ? (
              <p className="rounded-md border border-warn/40 bg-warn-soft/60 px-3 py-2 text-[10px] leading-relaxed text-warn">
                该版本快照的指标口径与当前不同，指标数值不与其他版本直接比较。
              </p>
            ) : null}

            <div className="grid gap-2 sm:grid-cols-2">
              {[
                { label: '我', side: activeStyleComparison.self, avatar: null },
                {
                  label: contact.displayName,
                  side: activeStyleComparison.contact,
                  avatar: contact,
                },
              ].map((entry) => (
                <div
                  key={entry.label}
                  className="flex items-start gap-2.5 rounded-md border border-line bg-surface-muted/40 px-3 py-2"
                >
                  <ContactAvatar
                    className="mt-0.5"
                    name={entry.avatar?.displayName ?? entry.label}
                    avatarUrl={entry.avatar?.avatarUrl}
                    platform={entry.avatar?.source}
                    size="sm"
                    isGroup={entry.avatar?.kind === 'group'}
                    showPlatformBadge={Boolean(entry.avatar)}
                  />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[12px] font-medium text-ink">{entry.label}</span>
                      <Badge tone={entry.side.side === 'self' ? 'accent' : 'success'}>
                        {metricConfidenceLabels[entry.side.confidence]}
                      </Badge>
                    </div>
                    <p className="mt-1 text-[10px] text-ink-muted">
                      有效文本 {entry.side.sample.textMessages.toLocaleString('zh-CN')} 条
                      {entry.side.sample.spanDays > 0
                        ? ` · 覆盖约 ${entry.side.sample.spanDays} 天`
                        : ''}
                    </p>
                  </div>
                </div>
              ))}
            </div>

            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {STYLE_DIMENSION_DEFINITIONS.map((definition) => {
                const selfMetric = activeStyleComparison.self.metrics.find(
                  (metric) => metric.key === definition.key,
                )
                const contactMetric = activeStyleComparison.contact.metrics.find(
                  (metric) => metric.key === definition.key,
                )
                return (
                  <button
                    key={definition.key}
                    type="button"
                    onClick={() => setActiveStyleDimension(definition.key)}
                    className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-3 text-left transition-colors hover:border-ink-muted/50 hover:bg-surface-muted/40"
                  >
                    <span className="text-[12px] font-medium text-ink">{definition.label}</span>
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[11px]">
                      <span className="text-accent">
                        我{' '}
                        {selfMetric?.value === null ? '证据不足' : `${selfMetric?.value ?? '—'}%`}
                      </span>
                      <span className="text-success">
                        {contact.displayName}{' '}
                        {contactMetric?.value === null
                          ? '证据不足'
                          : `${contactMetric?.value ?? '—'}%`}
                      </span>
                    </div>
                    <p className="line-clamp-2 text-[10px] leading-relaxed text-ink-muted">
                      {contactMetric?.explanation ?? selfMetric?.explanation ?? ''}
                    </p>
                    <span className="text-[10px] text-accent">查看定义与证据</span>
                  </button>
                )
              })}
            </div>

            <p className="text-[11px] leading-relaxed text-ink-muted">
              指标口径见各维度说明：主动性 = 该方先开口的对话段占比；直接度 =
              不含模糊词的消息占比；情绪 / 关心 = 相关语言消息占比； 回应 = 1
              小时内回应的轮次占比；丰富度 = 去重二字片段占比（均匀抽样，最多 300 条）。
              双方始终使用同一口径；样本不足的维度显示证据不足，不补 0，也不代表关系变差。
            </p>
          </>
        ) : (
          <p className="text-[12px] text-ink-muted">
            还没有可用于对比的文本消息；导入聊天记录后会自动生成双方表达风格指标。
          </p>
        )}
      </Card>

      <Card className="flex flex-col gap-4 p-5">
        <SectionHeading
          level={3}
          title="交流风格画像"
          description="来自真实聊天的表达习惯，不构成心理诊断。"
        />
        <p className="text-[11px] leading-relaxed text-ink-muted">{styleMetrics.note}</p>

        {styleMetrics.metrics.length > 0 ? (
          <div className="grid gap-3 sm:grid-cols-2">
            {styleMetrics.metrics.map((metric) => (
              <div key={metric.key} className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <span className="text-[12px] text-ink">{metric.label}</span>
                  <span className="text-[12px] font-semibold tabular-nums text-ink">
                    {metric.value}
                    {metric.unit === '%' ? '%' : ` ${metric.unit}`}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-surface-sunken">
                  <div
                    className="h-full rounded-full bg-accent"
                    style={{
                      width: `${Math.min(100, Math.round((metric.value / metric.max) * 100))}%`,
                    }}
                  />
                </div>
                <p className="text-[10px] leading-relaxed text-ink-muted">
                  {metric.explanation} · 样本 {metric.sample.toLocaleString('zh-CN')}
                </p>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[12px] text-ink-muted">
            对方发送的文本消息不足 10 条，暂不生成量化指标，避免用少量样本下结论。
          </p>
        )}

        {styleMetrics.phrases.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <h4 className="text-[12px] font-medium text-ink">高频表达片段</h4>
            <div className="flex flex-wrap gap-1.5">
              {styleMetrics.phrases.map((phrase) => (
                <span
                  key={phrase.text}
                  className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-muted/50 px-2 py-0.5 text-[11px] text-ink-soft"
                >
                  {phrase.text}
                  <span className="text-[10px] text-ink-muted">×{phrase.count}</span>
                </span>
              ))}
            </div>
            <p className="text-[10px] text-ink-muted">
              仅统计出现 3 次以上的 2–4 字片段，已过滤常见虚词，不等同于口头禅。
            </p>
          </div>
        ) : null}

        {styleMetrics.scenes.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <h4 className="text-[12px] font-medium text-ink">不同场景下的表达</h4>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[420px] text-left text-[11px]">
                <thead className="text-ink-muted">
                  <tr className="border-b border-line">
                    <th className="py-1.5 pr-3 font-medium">场景</th>
                    <th className="py-1.5 pr-3 font-medium">消息数</th>
                    <th className="py-1.5 pr-3 font-medium">平均句长</th>
                    <th className="py-1.5 pr-3 font-medium">情绪表达</th>
                    <th className="py-1.5 font-medium">提问</th>
                  </tr>
                </thead>
                <tbody>
                  {styleMetrics.scenes.map((scene) => (
                    <tr key={scene.scene} className="border-b border-line/60 last:border-0">
                      <td className="py-1.5 pr-3 text-ink-soft">{scene.scene}</td>
                      <td className="py-1.5 pr-3 tabular-nums text-ink-muted">{scene.sample}</td>
                      <td className="py-1.5 pr-3 tabular-nums text-ink-muted">
                        {scene.avgLength === null ? '—' : `${scene.avgLength} 字`}
                      </td>
                      <td className="py-1.5 pr-3 tabular-nums text-ink-muted">
                        {scene.emotionRate === null ? '—' : `${scene.emotionRate}%`}
                      </td>
                      <td className="py-1.5 tabular-nums text-ink-muted">
                        {scene.questionRate === null ? '—' : `${scene.questionRate}%`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        {styleMetrics.examples.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <h4 className="text-[12px] font-medium text-ink">典型表达示例</h4>
            <ul className="flex flex-col divide-y divide-line/70">
              {styleMetrics.examples.map((example) => (
                <li
                  key={example.messageId}
                  className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0"
                >
                  <div className="flex flex-wrap items-center gap-2 text-[10px] text-ink-muted">
                    <span className="tabular-nums">{example.timeLabel}</span>
                    <span>{example.sender}</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-ink-soft">{example.text}</p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Card>

      <Card className="flex flex-col gap-3 p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 items-start gap-3">
            <ContactAvatar
              className="mt-0.5"
              name={contact.displayName}
              avatarUrl={contact.avatarUrl}
              platform={contact.source}
              size="md"
              isGroup={contact.kind === 'group'}
              showPlatformBadge
              ring
            />
            <div className="flex min-w-0 flex-col gap-1">
              <SectionHeading
                level={3}
                title="人物表达风格档案"
                description="归纳通常的表达方式，不代表关系态度。"
              />
              <p className="text-[11px] text-ink-muted">
                {record
                  ? `版本 ${record.version} · 已分析 ${record.source.analyzedMessages.toLocaleString('zh-CN')} 条消息 · ${formatDate(record.source.firstAt)} 至 ${formatDate(record.source.lastAt)} · ${record.source.batches} 批 · 更新于 ${formatDate(record.updatedAt)}`
                  : '还没有建立风格档案。首次建档会按消息顺序分批读取你已授权的聊天记录。'}
              </p>
            </div>
          </div>
          <Badge tone={pendingMessages.length > 0 ? 'accent' : 'neutral'} dot>
            未分析消息 {pendingMessages.length.toLocaleString('zh-CN')} 条
          </Badge>
        </div>

        {pendingMessages.length === 0 ? (
          <p className="text-[12px] text-ink-muted">
            当前没有新的消息可用于更新风格档案；导入新增聊天记录后会出现在这里。
          </p>
        ) : (
          <>
            <div className="flex items-start gap-2 rounded-md border border-line bg-surface-muted/40 px-3 py-2 text-[11px] leading-relaxed text-ink-muted">
              <Icon name="info" size={14} className="mt-0.5" />
              <span>
                按消息时间顺序连续分批处理，不做随机抽样。本次将处理 {runBatches.length} 批（共{' '}
                {runBatches.reduce((sum, batch) => sum + batch.length, 0)} 条消息）
                {allBatches.length > runBatches.length
                  ? `；剩余 ${allBatches.length - runBatches.length} 批会在下次继续。`
                  : '。'}
              </span>
            </div>
            <ModelSelect
              options={options}
              selection={selection}
              onChange={setSelection}
              disabled={running}
              hint="人物风格与关系分析共用同一套模型配置与 API Key。"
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
              我同意把本次 {runBatches.reduce((sum, batch) => sum + batch.length, 0)}{' '}
              条聊天记录发送给所选模型，用于归纳该联系人的表达风格。
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                size="md"
                disabled={running || !consent || !selection}
                onClick={() => void handleBuild()}
              >
                {running
                  ? '正在归纳表达风格…'
                  : record
                    ? '分析新增消息并更新档案'
                    : '建立人物风格档案'}
              </Button>
              {progress ? (
                <span className="text-[11px] text-ink-muted">
                  第 {progress.done} / {progress.total} 批完成
                </span>
              ) : null}
            </div>
          </>
        )}
      </Card>

      {record ? (
        <>
          <Card className="flex flex-col gap-3 p-5">
            <SectionHeading
              level={3}
              title="当前风格档案"
              description="每条特征标注依据、频率与可信度。"
            />
            <ProfileView profile={record.profile} onEvidence={setEvidence} />
          </Card>

          {versions.length > 1 ? (
            <Card className="flex flex-col gap-2 p-5">
              <SectionHeading
                level={3}
                title="历史版本"
                description="更新风味档案不会覆盖旧版本。"
              />
              <ul className="flex flex-col divide-y divide-line/70">
                {versions.slice(0, 6).map((version) => (
                  <li
                    key={version.version}
                    className="flex flex-wrap items-center gap-2 py-2 first:pt-0 last:pb-0"
                  >
                    <span className="text-[12px] tabular-nums text-ink-muted">
                      版本 {version.version}
                    </span>
                    <span className="text-[11px] text-ink-muted">
                      {formatDate(version.createdAt)} · {version.source.analyzedMessages ?? 0}{' '}
                      条消息
                      {version.model ? ` · ${version.model}` : ''}
                    </span>
                    <Badge tone="outline" className="ml-auto">
                      {version.profile.language.length + version.profile.communication.length}{' '}
                      条特征
                    </Badge>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </>
      ) : null}

      <LegacyProfilesCard records={legacyProfiles} onEvidence={setEvidence} />

      <Dialog
        open={activeStyleMetric !== null}
        onClose={() => setActiveStyleDimension(null)}
        title={activeStyleMetric ? `${activeStyleMetric.label} · 双方对比` : '表达风格维度'}
        size="md"
      >
        {activeStyleMetric && activeSelfStyleMetric ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <p className="text-[12px] leading-relaxed text-ink-soft">
                {activeStyleMetric.definition}
              </p>
              <p className="text-[10px] text-ink-muted">统计口径：{activeStyleMetric.basis}</p>
              <p className="text-[10px] text-ink-muted">
                时期：{activeStylePoint?.label ?? '当前'} ·{' '}
                {activeStylePoint?.source === 'saved'
                  ? '已保存快照'
                  : activeStylePoint?.source === 'derived'
                    ? '按消息回溯计算'
                    : '实时计算'}
              </p>
            </div>

            <div className="grid gap-2 sm:grid-cols-2">
              {[
                {
                  label: '我',
                  metric: activeSelfStyleMetric,
                  sample: activeStyleComparison?.self.sample.textMessages ?? 0,
                  avatar: null,
                },
                {
                  label: contact.displayName,
                  metric: activeStyleMetric,
                  sample: activeStyleComparison?.contact.sample.textMessages ?? 0,
                  avatar: contact,
                },
              ].map((entry) => (
                <div key={entry.label} className="rounded-md border border-line px-3 py-2">
                  <div className="flex items-center gap-2">
                    <ContactAvatar
                      name={entry.avatar?.displayName ?? entry.label}
                      avatarUrl={entry.avatar?.avatarUrl}
                      platform={entry.avatar?.source}
                      size="xs"
                      isGroup={entry.avatar?.kind === 'group'}
                    />
                    <p className="text-[10px] text-ink-muted">{entry.label}</p>
                  </div>
                  <p className="mt-0.5 text-lg font-semibold tabular-nums text-ink">
                    {entry.metric.value === null ? '证据不足' : `${entry.metric.value}%`}
                  </p>
                  <p className="text-[10px] leading-relaxed text-ink-muted">
                    {entry.metric.detail}
                  </p>
                  <p className="mt-1 text-[10px] text-ink-muted">
                    {metricConfidenceLabels[entry.metric.confidence]} · 有效分母{' '}
                    {entry.metric.sample} · 该方文本 {entry.sample.toLocaleString('zh-CN')} 条
                  </p>
                </div>
              ))}
            </div>

            <p className="rounded-md border border-line bg-surface-muted/40 px-3 py-2 text-[10px] leading-relaxed text-ink-muted">
              该维度只表示可观察的语言行为，不解释为固定人格、心理诊断或感情程度；证据不足时不会补
              0。
            </p>

            <div className="flex flex-col gap-3">
              {[
                { key: 'self', label: '我', metric: activeSelfStyleMetric },
                { key: 'contact', label: contact.displayName, metric: activeStyleMetric },
              ].map((entry) => (
                <div key={entry.key} className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-[12px] font-semibold text-ink">
                      {entry.label}的真实消息证据
                    </h4>
                    {entry.metric.evidence.length > 0 ? (
                      <button
                        type="button"
                        onClick={() =>
                          setEvidence(entry.metric.evidence.map((item) => item.messageId))
                        }
                        className="text-[11px] text-accent hover:underline"
                      >
                        查看全部（{entry.metric.evidence.length}）
                      </button>
                    ) : null}
                  </div>
                  {entry.metric.evidence.length === 0 ? (
                    <p className="text-[10px] leading-relaxed text-ink-muted">
                      该维度没有匹配到可回查的消息；只表示缺少此类表达的证据，不代表关系变化。
                    </p>
                  ) : (
                    <ul className="flex flex-col divide-y divide-line/70">
                      {entry.metric.evidence.map((item) => (
                        <li key={item.messageId} className="flex flex-col gap-0.5 py-1.5">
                          <div className="flex flex-wrap items-center gap-2 text-[10px] text-ink-muted">
                            <span className="tabular-nums">{item.timeLabel}</span>
                            <span>{item.sender}</span>
                          </div>
                          <p className="text-[11px] leading-relaxed text-ink-soft">{item.text}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : null}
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
