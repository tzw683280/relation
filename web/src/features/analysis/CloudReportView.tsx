import { useEffect, useState } from 'react'
import { fetchMessagesByIds } from '@/features/evidence/cloud'
import { requireToken } from '@/features/auth/store'

import { ContactAvatar } from '@/components/common/ContactAvatar'
import { DimensionRadar, type RadarAxis, type RadarSeries } from '@/features/archive/DimensionRadar'
import { Badge, type BadgeTone } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Icon } from '@/components/ui/Icon'
import { Select } from '@/components/ui/Input'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { StatTile } from '@/components/ui/StatTile'
import type { CloudReport } from '@/features/reports/cloud'
import type { ContactIdentity } from '@/features/analysis/AnalysisUi'
import {
  cloudSectionTitles,
  judgementLabels,
  resolveSectionKey,
  type CloudJudgement,
  type CloudReportContent,
  type CloudSectionKey,
  type ReportClaim,
  type ReportEvidence,
  type ReportSection,
} from './cloud-analysis'
import {
  distillFocus,
  FOCUS_PRESETS,
  isFocusEmpty,
  normalizeFocusInput,
  type AnalysisFocusInput,
} from './focus'

const judgementTones: Record<CloudJudgement, BadgeTone> = {
  fact: 'success',
  inference: 'accent',
  insufficient_evidence: 'neutral',
}

const PLATFORM_LABELS: Record<string, string> = {
  wechat: '微信',
  qq: 'QQ',
  file: '文件导入',
}

/** 阅读层级：结论 → 趋势 → 雷达 → 转折点 → 表达 → 需求 → 重点 → 建议 → 原始证据。 */
interface ReportGroup {
  id: string
  eyebrow: string
  title: string
  description: string
  keys: CloudSectionKey[]
}

const CONCLUSION_GROUP: ReportGroup = {
  id: 'conclusion',
  eyebrow: '核心',
  title: '核心关系结论',
  description: '先看结论，再读后面的细节与证据。',
  keys: ['overview'],
}

const TREND_GROUP: ReportGroup = {
  id: 'trend',
  eyebrow: '趋势',
  title: '关系变化趋势',
  description: '按时间尺度区分单次事件、重复模式与长期趋势。',
  keys: ['stages', 'investment'],
}

const TURNING_GROUP: ReportGroup = {
  id: 'turning',
  eyebrow: '时间线',
  title: '关系转折点时间线',
  description: '按报告给出的先后顺序排列，每个节点都能回查原始消息。',
  keys: ['turning_points'],
}

const EXPRESSION_GROUP: ReportGroup = {
  id: 'expression',
  eyebrow: '表达',
  title: '双方表达与沟通模式',
  description: '说了什么、做了什么，以及一来一回形成的互动循环。',
  keys: ['communication', 'emotion', 'interaction', 'strengths'],
}

const NEEDS_GROUP: ReportGroup = {
  id: 'needs',
  eyebrow: '需求',
  title: '双方需求错位分析',
  description: '明确表达的需求、行为支持的可能需求，以及目前无法确认的部分。',
  keys: ['needs', 'positives', 'conflicts'],
}

const ADVICE_GROUP: ReportGroup = {
  id: 'advice',
  eyebrow: '建议',
  title: '后续相处与沟通建议',
  description: '建立在本次报告具体结论上的可执行建议。',
  keys: ['suggestions'],
}

const REPORT_GROUPS: readonly ReportGroup[] = [
  CONCLUSION_GROUP,
  TREND_GROUP,
  TURNING_GROUP,
  EXPRESSION_GROUP,
  NEEDS_GROUP,
  ADVICE_GROUP,
]

/** 雷达维度：直接对应报告分区，不新增数据口径。 */
const RADAR_AXES: readonly RadarAxis[] = [
  { key: 'overview', label: '关系概况', shortLabel: '概况' },
  { key: 'communication', label: '沟通风格', shortLabel: '沟通' },
  { key: 'emotion', label: '情绪表达', shortLabel: '情绪' },
  { key: 'interaction', label: '互动模式', shortLabel: '互动' },
  { key: 'investment', label: '投入程度', shortLabel: '投入' },
  { key: 'needs', label: '需求期待', shortLabel: '需求' },
]

/** 与报告生成时的单分区结论上限一致（见 cloud-analysis 的 MAX_CLAIMS_PER_SECTION）。 */
const MAX_CLAIMS_PER_SECTION = 6
const JUDGEMENT_WEIGHT: Record<CloudJudgement, number> = {
  fact: 1,
  inference: 0.6,
  insufficient_evidence: 0,
}

/** 预设重点方向对应的报告分区；与 focus.ts 中各预设的 sections 语义保持一致。 */
const FOCUS_PRESET_SECTION_KEYS: Record<string, CloudSectionKey[]> = {
  emotion_needs: ['emotion', 'needs'],
  distance: ['stages', 'turning_points'],
  communication: ['communication', 'interaction', 'strengths'],
  conflicts: ['conflicts'],
  trust: ['investment', 'interaction'],
  future: ['stages', 'suggestions'],
}

/** 每条结论默认展示的证据预览条数；完整证据在文末「原始聊天证据」中全部列出。 */
const EVIDENCE_PREVIEW_LIMIT = 2

function isCloudReport(value: unknown): value is CloudReportContent {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<CloudReportContent>
  return (
    candidate.version === 2 &&
    typeof candidate.headline === 'string' &&
    typeof candidate.overview === 'string' &&
    Boolean(candidate.scope) &&
    typeof candidate.scope?.totalMessages === 'number' &&
    Boolean(candidate.model) &&
    typeof candidate.model?.model === 'string' &&
    Array.isArray(candidate.sections) &&
    candidate.sections.every(
      (section) => section && typeof section.title === 'string' && Array.isArray(section.claims),
    )
  )
}

function formatStamp(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '未知时间'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function sectionTitleOf(section: ReportSection): string {
  return section.title || cloudSectionTitles[section.key] || section.key
}

function hasSupportedClaim(section: ReportSection | undefined): boolean {
  return Boolean(section?.claims.some((claim) => claim.judgement !== 'insufficient_evidence'))
}

/** 维度证据支撑度：有证据支撑的结论数（事实 1、推测 0.6）÷ 单维度上限，封顶 100。 */
function supportOf(section: ReportSection | undefined): number | null {
  if (!section || !hasSupportedClaim(section)) return null
  const score = section.claims.reduce((sum, claim) => sum + JUDGEMENT_WEIGHT[claim.judgement], 0)
  return Math.min(100, Math.round((score / MAX_CLAIMS_PER_SECTION) * 100))
}

function resolveFocusKeys(
  focus: AnalysisFocusInput,
  sections: ReportSection[],
): Set<CloudSectionKey> {
  const keys = new Set<CloudSectionKey>()
  for (const preset of FOCUS_PRESETS) {
    if (!focus.presets.includes(preset.key)) continue
    for (const key of FOCUS_PRESET_SECTION_KEYS[preset.key] ?? []) keys.add(key)
  }
  const titles = distillFocus(focus)?.overlaps ?? []
  for (const title of titles) {
    const resolved = resolveSectionKey(title)
    if (resolved) keys.add(resolved)
  }
  for (const section of sections) {
    const title = sectionTitleOf(section)
    if (!title) continue
    if (titles.some((item) => item.includes(title) || title.includes(item))) keys.add(section.key)
  }
  return keys
}

function EvidenceCard({ item }: { item: ReportEvidence }) {
  return (
    <div className="rounded-md border border-line bg-surface p-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-ink-muted">
        <span className="font-medium text-ink-soft">{item.sender}</span>
        <span>{item.timeLabel}</span>
        <span className="font-mono">#{item.messageId.slice(0, 8)}</span>
        {item.externalId ? <span className="font-mono">原始ID {item.externalId}</span> : null}
      </div>
      <p className="mt-1 text-[12px] leading-relaxed whitespace-pre-wrap break-words text-ink-soft">
        {item.text || '（无文本内容）'}
      </p>
    </div>
  )
}

function ClaimCard({
  claim,
  onViewEvidence,
  showEvidencePreview = true,
}: {
  claim: ReportClaim
  onViewEvidence?: (messageIds: string[]) => void
  showEvidencePreview?: boolean
}) {
  const preview = showEvidencePreview ? claim.evidence.slice(0, EVIDENCE_PREVIEW_LIMIT) : []
  const hidden = showEvidencePreview ? claim.evidence.length - preview.length : 0

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface-muted/40 p-3">
      <div className="flex flex-wrap items-start gap-2">
        <Badge tone={judgementTones[claim.judgement]}>{judgementLabels[claim.judgement]}</Badge>
        <p className="min-w-0 flex-1 text-[13px] leading-relaxed text-ink text-pretty">
          {claim.conclusion}
        </p>
      </div>
      {claim.note ? (
        <p className="text-[11px] leading-relaxed text-ink-muted">{claim.note}</p>
      ) : null}
      {preview.length > 0 ? (
        <div className="flex flex-col gap-2">
          {preview.map((item) => (
            <EvidenceCard key={`${claim.id}-${item.messageId}`} item={item} />
          ))}
          {hidden > 0 ? (
            <p className="text-[11px] text-ink-muted">
              另有 {hidden} 条证据，完整原文见文末「原始聊天证据」。
            </p>
          ) : null}
        </div>
      ) : null}
      {claim.evidence.length === 0 ? (
        <p className="text-[11px] text-ink-muted">该结论没有可引用的聊天原文。</p>
      ) : null}
      {onViewEvidence && claim.evidence.length > 0 ? (
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          leadingIcon="search"
          onClick={() => onViewEvidence(claim.evidence.map((item) => item.messageId))}
        >
          在原始聊天记录中核对（权限校验）
        </Button>
      ) : null}
    </div>
  )
}

function ClaimList({
  claims,
  onViewEvidence,
  showEvidencePreview = true,
}: {
  claims: ReportClaim[]
  onViewEvidence?: (messageIds: string[]) => void
  showEvidencePreview?: boolean
}) {
  return (
    <ul className="flex flex-col gap-3">
      {claims.map((claim) => (
        <li key={claim.id}>
          <ClaimCard
            claim={claim}
            onViewEvidence={onViewEvidence}
            showEvidencePreview={showEvidencePreview}
          />
        </li>
      ))}
    </ul>
  )
}

function SectionClaims({
  section,
  onViewEvidence,
}: {
  section: ReportSection
  onViewEvidence?: (messageIds: string[]) => void
}) {
  return (
    <div className="flex flex-col gap-3">
      <SectionHeading level={3} title={sectionTitleOf(section)} />
      <ClaimList claims={section.claims} onViewEvidence={onViewEvidence} />
    </div>
  )
}

/** 转折点时间线：结论按顺序排成一条竖线，每个节点保留证据与回查入口。 */
function TurningTimeline({
  section,
  onViewEvidence,
}: {
  section: ReportSection
  onViewEvidence?: (messageIds: string[]) => void
}) {
  const last = section.claims.length - 1
  return (
    <ol className="flex flex-col">
      {section.claims.map((claim, index) => (
        <li key={claim.id} className="relative flex gap-3 pb-4 last:pb-0">
          <span aria-hidden="true" className="relative flex w-2 shrink-0 justify-center">
            {index < last ? <span className="absolute top-4 bottom-[-16px] w-px bg-line" /> : null}
            <span className="mt-1.5 size-2 rounded-full bg-accent" />
          </span>
          <div className="min-w-0 flex-1">
            <ClaimCard claim={claim} onViewEvidence={onViewEvidence} />
          </div>
        </li>
      ))}
    </ol>
  )
}

function ReportComparison({
  current,
  history,
}: {
  current: CloudReportContent
  history: CloudReport[]
}) {
  const [selection, setSelection] = useState('')
  const options = history.flatMap((item) =>
    isCloudReport(item.content) && item.content.model.generatedAt !== current.model.generatedAt
      ? [{ item, content: item.content }]
      : [],
  )
  const previous = options.find(({ item }) => item.id === selection) ?? options[0]
  if (!previous) return null
  const columns = [
    { label: '所选历史报告', content: previous.content },
    { label: '当前报告', content: current },
  ]
  return (
    <section className="space-y-3 px-4 py-5" aria-label="历史报告对比">
      <SectionHeading level={2} title="历史报告对比" />
      <Select
        aria-label="选择用来对比的历史报告"
        value={previous.item.id}
        onChange={(event) => setSelection(event.target.value)}
      >
        {options.map(({ item }) => (
          <option key={item.id} value={item.id}>
            {item.title}
          </option>
        ))}
      </Select>
      <div className="grid gap-3 sm:grid-cols-2">
        {columns.map(({ label, content }) => (
          <div key={label} className="rounded-md bg-surface-muted/65 p-3">
            <h3 className="text-xs font-semibold text-accent">{label}</h3>
            <p className="text-xs text-ink-muted">
              {content.scope.firstAt ? formatStamp(content.scope.firstAt) : '时间未知'} –{' '}
              {content.scope.lastAt ? formatStamp(content.scope.lastAt) : '时间未知'}
            </p>
            <p className="mt-2 text-sm text-ink">{content.overview}</p>
          </div>
        ))}
      </div>
    </section>
  )
}

export function CloudReportView({
  content,
  ownerId,
  conversationId,
  onViewEvidence,
  identity,
  focus,
  history,
}: {
  content: unknown
  ownerId?: string | null
  conversationId?: string | null
  /** 可选：按消息 ID 回查当前账号下的原始聊天记录（权限校验）。 */
  onViewEvidence?: (messageIds: string[]) => void
  /** 报告所属联系人的身份信息；缺省时只使用报告内保存的名称，不做同名或跨平台匹配。 */
  identity?: ContactIdentity | null
  /** 本次用户自定义重点分析；随分析任务保存在服务端。 */
  focus?: AnalysisFocusInput | null
  history?: CloudReport[]
}) {
  // Saved snippets are not proof of ownership. Check IDs before rendering even inline previews.
  const [checked, setChecked] = useState<{
    content: unknown
    owner: string
    conversation?: string | null
    valid: Set<string>
  }>()
  useEffect(() => {
    if (
      !ownerId ||
      !isCloudReport(content) ||
      (content.scope.contactId && content.scope.contactId !== ownerId)
    )
      return
    const ids = content.sections.flatMap((section) =>
      section.claims.flatMap((claim) =>
        Array.isArray(claim.evidence) ? claim.evidence.map((e) => e.messageId) : [],
      ),
    )
    if (!ids.length) return
    let active = true
    void fetchMessagesByIds(
      requireToken(),
      ids,
      ownerId,
      conversationId ?? content.scope.conversationId,
    )
      .then(({ items }) => {
        if (active)
          setChecked({
            content,
            owner: ownerId,
            conversation: conversationId,
            valid: new Set(items.map((m) => m.id)),
          })
      })
      .catch(() => {
        if (active)
          setChecked({ content, owner: ownerId, conversation: conversationId, valid: new Set() })
      })
    return () => {
      active = false
    }
  }, [content, ownerId, conversationId])
  if (!isCloudReport(content)) {
    return (
      <div className="rounded-lg border border-dashed border-line bg-surface-muted p-6 text-sm text-ink-muted">
        该报告的存储格式无法识别，无法展示内容。
      </div>
    )
  }

  if (
    (content.scope.contactId && ownerId !== content.scope.contactId) ||
    (conversationId &&
      content.scope.conversationId &&
      conversationId !== content.scope.conversationId)
  ) {
    return (
      <p className="text-sm text-warn">
        这份报告与当前联系人或会话不匹配，归属待核对。原报告已保留。
      </p>
    )
  }
  const valid =
    checked &&
    checked.owner === ownerId &&
    checked.content === content &&
    checked.conversation === conversationId
      ? checked.valid
      : undefined
  let hidden = 0
  const report = !ownerId
    ? content
    : {
        ...content,
        sections: content.sections.map((section) => ({
          ...section,
          claims: section.claims.map((claim) => {
            const refs = Array.isArray(claim.evidence) ? claim.evidence : []
            const evidence = refs.filter((ref) => valid?.has(ref.messageId))
            hidden += refs.length - evidence.length
            return { ...claim, evidence }
          }),
        })),
      }
  const claims = report.sections.flatMap((section) => section.claims)
  const sectionByKey = new Map(report.sections.map((section) => [section.key, section]))
  // 保留待核实的观察，自动生成的空分区占位仍合并展示。
  const visibleSections = report.sections.filter((section) => hasSupportedClaim(section))
  const insufficientSections = report.sections.filter((section) => !hasSupportedClaim(section))
  const uncertainSections = insufficientSections
    .map((section) => ({
      ...section,
      claims: section.claims.filter((claim) => claim.id !== `${section.key}-insufficient`),
    }))
    .filter((section) => section.claims.length > 0)
  const groupedKeys = new Set(REPORT_GROUPS.flatMap((group) => group.keys))
  // 历史报告可能带有已不再使用的分区键：单独归入「其他分析维度」，保证不丢字段。
  const extraSections = visibleSections.filter((section) => !groupedKeys.has(section.key))

  const factCount = claims.filter((item) => item.judgement === 'fact').length
  const inferenceCount = claims.filter((item) => item.judgement === 'inference').length
  const insufficientCount = claims.filter(
    (item) => item.judgement === 'insufficient_evidence',
  ).length

  const name = identity?.name?.trim() || report.scope.contactName || '未知联系人'
  const platform = identity?.platform ?? null
  const platformLabel = platform ? (PLATFORM_LABELS[platform] ?? null) : null
  const isGroup = identity?.isGroup ?? report.scope.isGroup

  const normalizedFocus = focus ? normalizeFocusInput(focus) : null
  const focusInput = normalizedFocus && !isFocusEmpty(normalizedFocus) ? normalizedFocus : null
  const focusPresets = focusInput
    ? FOCUS_PRESETS.filter((preset) => focusInput.presets.includes(preset.key))
    : []
  const focusKeys = focusInput
    ? resolveFocusKeys(focusInput, report.sections)
    : new Set<CloudSectionKey>()
  const focusSections = focusInput
    ? visibleSections.filter((section) => focusKeys.has(section.key))
    : []

  const radarValues = Object.fromEntries(
    RADAR_AXES.map((axis) => [axis.key, supportOf(sectionByKey.get(axis.key as CloudSectionKey))]),
  ) as Record<string, number | null>
  const radarSeries: RadarSeries[] = [
    {
      id: 'support',
      label: '证据支撑度',
      color: 'var(--color-accent)',
      values: radarValues,
    },
  ]
  const radarHasValue = RADAR_AXES.some((axis) => radarValues[axis.key] !== null)

  const evidenceGroups = report.sections
    .map((section) => ({
      section,
      claims: section.claims.filter((claim) => claim.evidence.length > 0),
    }))
    .filter((group) => group.claims.length > 0)
  const evidenceTotal = evidenceGroups.reduce(
    (sum, group) => sum + group.claims.reduce((inner, claim) => inner + claim.evidence.length, 0),
    0,
  )

  const groupSections = (group: ReportGroup) =>
    group.keys
      .map((key) => sectionByKey.get(key))
      .filter((section): section is ReportSection => hasSupportedClaim(section))

  const conclusionSections = groupSections(CONCLUSION_GROUP)
  const trendSections = groupSections(TREND_GROUP)
  const turningSections = groupSections(TURNING_GROUP)
  const expressionSections = groupSections(EXPRESSION_GROUP)
  const needsSections = groupSections(NEEDS_GROUP)
  const adviceSections = groupSections(ADVICE_GROUP)

  return (
    <div className="flex flex-col gap-5">
      {hidden > 0 && (
        <p className="text-xs text-ink-muted">
          {valid
            ? `${hidden} 处原文引用暂无法确认归属，已隐藏并保留原报告待核对。`
            : '正在核对聊天证据来源…'}
        </p>
      )}
      {/* 身份区：这是谁、什么时候生成、覆盖哪段时间 */}
      <header className="flex flex-col gap-4 border-b border-line px-1 pb-4">
        <div className="flex flex-wrap items-center gap-4">
          <ContactAvatar
            name={name}
            avatarUrl={identity?.avatarUrl ?? null}
            platform={platform}
            size="2xl"
            ring
            showPlatformBadge
            isGroup={isGroup}
          />
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-lg leading-snug font-semibold text-ink">{name}</h3>
              {platformLabel ? <Badge tone="neutral">{platformLabel}</Badge> : null}
              {isGroup ? <Badge tone="neutral">群聊</Badge> : null}
              {report.integration ? (
                <Badge tone="accent">
                  整合自 {report.integration.sourceTitles.length} 份批次报告
                </Badge>
              ) : null}
            </div>
            <p className="text-[13px] text-ink-muted">{report.scope.conversationTitle}</p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-muted">
              <span className="inline-flex items-center gap-1">
                <Icon name="clock" size={12} />
                报告生成于 {formatStamp(report.model.generatedAt)}
              </span>
              <span>
                分析时间范围 {report.scope.firstAt ? formatStamp(report.scope.firstAt) : '时间未知'}{' '}
                ~ {report.scope.lastAt ? formatStamp(report.scope.lastAt) : '时间未知'}
              </span>
              <span>
                {report.model.providerName} · {report.model.model}
              </span>
            </div>
          </div>
        </div>

        {focusInput ? (
          <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface/70 p-3">
            <span className="text-[11px] font-medium text-ink-soft">本次重点分析</span>
            {focusInput.text ? (
              <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink">
                {focusInput.text}
              </p>
            ) : null}
            {focusPresets.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {focusPresets.map((preset) => (
                  <Badge key={preset.key} tone="neutral">
                    {preset.label}
                  </Badge>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </header>

      {/* 1 核心关系结论 */}
      <Card className="flex flex-col gap-4 p-4 sm:p-5">
        <SectionHeading level={2} title="报告概览" description={CONCLUSION_GROUP.description} />
        <p className="text-[17px] leading-snug font-semibold text-ink text-pretty">
          {report.headline}
        </p>
        <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink-soft">
          {report.overview}
        </p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <StatTile
            label="分析消息"
            value={report.scope.analyzedMessages.toLocaleString('zh-CN')}
            hint={`共 ${report.scope.totalMessages.toLocaleString('zh-CN')} 条`}
            accent="accent"
          />
          <StatTile label="事实结论" value={factCount} hint="有原文可直接确认" />
          <StatTile label="推测结论" value={inferenceCount} hint="基于多条消息推断" />
          <StatTile label="证据不足" value={insufficientCount} hint="现有记录无法判断" />
        </div>
        {conclusionSections.map((section) => (
          <SectionClaims key={section.key} section={section} onViewEvidence={onViewEvidence} />
        ))}
      </Card>

      <details className="report-group">
        <summary>深度分析</summary>
        <div className="report-group-body">
          {/* 5 双方表达与沟通模式 */}
          {expressionSections.length > 0 ? (
            <Card className="flex flex-col gap-4 p-4 sm:p-5">
              <SectionHeading
                level={2}
                eyebrow={EXPRESSION_GROUP.eyebrow}
                title={EXPRESSION_GROUP.title}
                description={EXPRESSION_GROUP.description}
              />
              {expressionSections.map((section) => (
                <SectionClaims
                  key={section.key}
                  section={section}
                  onViewEvidence={onViewEvidence}
                />
              ))}
            </Card>
          ) : null}

          {/* 6 双方需求错位分析 */}
          {needsSections.length > 0 ? (
            <Card className="flex flex-col gap-4 p-4 sm:p-5">
              <SectionHeading
                level={2}
                eyebrow={NEEDS_GROUP.eyebrow}
                title={NEEDS_GROUP.title}
                description={NEEDS_GROUP.description}
              />
              {needsSections.map((section) => (
                <SectionClaims
                  key={section.key}
                  section={section}
                  onViewEvidence={onViewEvidence}
                />
              ))}
            </Card>
          ) : null}

          {/* 7 重点分析结果 */}
          <Card className="flex flex-col gap-4 p-4 sm:p-5">
            <SectionHeading
              level={2}
              eyebrow="重点"
              title="重点分析结果"
              description="重点分析与默认框架在同一份报告里完成；这里只重新汇总与重点直接相关的维度结论。"
            />
            {focusInput ? (
              <>
                <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface-muted/40 p-3">
                  <span className="text-[11px] font-medium text-ink-soft">你本次提出的重点</span>
                  {focusInput.text ? (
                    <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink">
                      {focusInput.text}
                    </p>
                  ) : null}
                  {focusPresets.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {focusPresets.map((preset) => (
                        <Badge key={preset.key} tone="neutral">
                          {preset.label}
                        </Badge>
                      ))}
                    </div>
                  ) : null}
                </div>
                {focusSections.length > 0 ? (
                  focusSections.map((section) => (
                    <div key={section.key} className="flex flex-col gap-3">
                      <SectionHeading level={3} title={sectionTitleOf(section)} />
                      <ClaimList
                        claims={section.claims}
                        onViewEvidence={onViewEvidence}
                        showEvidencePreview={false}
                      />
                    </div>
                  ))
                ) : (
                  <p className="text-[12px] leading-relaxed text-ink-muted">
                    本次重点没有匹配到固定维度，模型已把它并入整体分析；请结合上面各分区结论阅读。
                  </p>
                )}
              </>
            ) : (
              <div className="flex flex-col gap-2">
                <p className="text-[12px] leading-relaxed text-ink-muted">
                  本次没有填写重点分析，报告按默认关系分析框架生成。
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {visibleSections.map((section) => (
                    <Badge key={section.key} tone="neutral">
                      {sectionTitleOf(section)}
                    </Badge>
                  ))}
                </div>
              </div>
            )}
          </Card>

          {/* 后续相处与沟通建议 */}
          {adviceSections.length > 0 ? (
            <Card className="flex flex-col gap-4 p-4 sm:p-5">
              <SectionHeading
                level={2}
                eyebrow={ADVICE_GROUP.eyebrow}
                title={ADVICE_GROUP.title}
                description={ADVICE_GROUP.description}
              />
              {adviceSections.map((section) => (
                <SectionClaims
                  key={section.key}
                  section={section}
                  onViewEvidence={onViewEvidence}
                />
              ))}
            </Card>
          ) : null}

          {/* 历史分区键：不丢弃任何已保存的维度 */}
          {extraSections.length > 0 ? (
            <Card className="flex flex-col gap-4 p-4 sm:p-5">
              <SectionHeading
                level={2}
                eyebrow="其他"
                title="其他分析维度"
                description="这份报告保存了当前框架之外的分区，原样保留。"
              />
              {extraSections.map((section) => (
                <SectionClaims
                  key={section.key}
                  section={section}
                  onViewEvidence={onViewEvidence}
                />
              ))}
            </Card>
          ) : null}
        </div>
      </details>

      <details className="report-group">
        <summary>证据与变化</summary>
        <div className="report-group-body">
          {history?.length ? <ReportComparison current={report} history={history} /> : null}
          {/* 2 关系变化趋势 */}
          {trendSections.length > 0 ? (
            <Card className="flex flex-col gap-4 p-4 sm:p-5">
              <SectionHeading
                level={2}
                eyebrow={TREND_GROUP.eyebrow}
                title={TREND_GROUP.title}
                description={TREND_GROUP.description}
              />
              {trendSections.map((section) => (
                <SectionClaims
                  key={section.key}
                  section={section}
                  onViewEvidence={onViewEvidence}
                />
              ))}
            </Card>
          ) : null}

          {/* 3 多维关系雷达图 */}
          <Card className="flex flex-col gap-4 p-4 sm:p-5">
            <SectionHeading
              level={2}
              eyebrow="维度"
              title="多维关系雷达图"
              description="每个维度显示本报告在该维度上的证据支撑度，不是关系好坏评分。"
            />
            {radarHasValue ? (
              <DimensionRadar
                className="mx-auto"
                axes={[...RADAR_AXES]}
                series={radarSeries}
                ariaLabel={`${name} 的多维关系雷达图：各维度证据支撑度`}
              />
            ) : (
              <p className="rounded-md border border-dashed border-line bg-surface-muted/60 px-3 py-2 text-[12px] text-ink-muted">
                各维度都没有可支撑的结论，暂不绘制雷达图。
              </p>
            )}
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {RADAR_AXES.map((axis) => {
                const section = sectionByKey.get(axis.key as CloudSectionKey)
                const value = radarValues[axis.key]
                const supported = section?.claims.filter(
                  (claim) => claim.judgement !== 'insufficient_evidence',
                )
                const evidenceCount =
                  section?.claims.reduce((sum, claim) => sum + claim.evidence.length, 0) ?? 0
                return (
                  <div
                    key={axis.key}
                    className="flex flex-col gap-1 rounded-md border border-line bg-surface-muted/40 px-3 py-2"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[12px] font-medium text-ink">{axis.label}</span>
                      <span className="text-[13px] font-semibold tabular-nums text-ink">
                        {value === null ? '证据不足' : `${value}%`}
                      </span>
                    </div>
                    <p className="text-[11px] text-ink-muted">
                      结论 {supported?.length ?? 0} 条 · 证据 {evidenceCount} 条
                    </p>
                  </div>
                )
              })}
            </div>
            <p className="text-[11px] leading-relaxed text-ink-muted">
              支撑度 = 该维度有证据支撑的结论数（事实按 1、推测按 0.6 计）÷ 单维度结论上限{' '}
              {MAX_CLAIMS_PER_SECTION}，最高 100%；没有可支撑结论的维度显示「证据不足」，不补 0。
            </p>
          </Card>

          {/* 4 关系转折点时间线 */}
          {turningSections.length > 0 ? (
            <Card className="flex flex-col gap-4 p-4 sm:p-5">
              <SectionHeading
                level={2}
                eyebrow={TURNING_GROUP.eyebrow}
                title={TURNING_GROUP.title}
                description={TURNING_GROUP.description}
              />
              {turningSections.map((section) => (
                <TurningTimeline
                  key={section.key}
                  section={section}
                  onViewEvidence={onViewEvidence}
                />
              ))}
            </Card>
          ) : null}

          {/* 8 原始聊天证据 */}
          <Card className="flex flex-col gap-4 p-4 sm:p-5">
            <SectionHeading
              level={2}
              eyebrow="证据"
              title="原始聊天证据"
              description={`共 ${evidenceTotal} 条原文，按结论分组；每组都能回到原始聊天记录核对。`}
            />
            {evidenceGroups.length === 0 ? (
              <p className="text-[12px] text-ink-muted">这份报告没有可回查的聊天原文。</p>
            ) : (
              evidenceGroups.map(({ section, claims: groupClaims }) => (
                <div key={section.key} className="flex flex-col gap-3">
                  <SectionHeading level={3} title={sectionTitleOf(section)} />
                  <ul className="flex flex-col gap-3">
                    {groupClaims.map((claim) => (
                      <li key={claim.id} className="flex flex-col gap-2">
                        <div className="flex flex-wrap items-start gap-2">
                          <Badge tone={judgementTones[claim.judgement]}>
                            {judgementLabels[claim.judgement]}
                          </Badge>
                          <p className="min-w-0 flex-1 text-[12px] leading-relaxed text-ink-soft text-pretty">
                            {claim.conclusion}
                          </p>
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {claim.evidence.map((item) => (
                            <EvidenceCard key={`${claim.id}-${item.messageId}`} item={item} />
                          ))}
                        </div>
                        {onViewEvidence ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="self-start"
                            leadingIcon="search"
                            onClick={() =>
                              onViewEvidence(claim.evidence.map((item) => item.messageId))
                            }
                          >
                            在原始聊天记录中核对（权限校验）
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            )}
          </Card>
        </div>
      </details>

      {insufficientSections.length > 0 ? (
        <p className="rounded-md border border-dashed border-line bg-surface-muted/60 px-3 py-2 text-[11px] leading-relaxed text-ink-muted">
          以下部分暂无法确认：
          {insufficientSections.map((section) => sectionTitleOf(section)).join('、')}。
        </p>
      ) : null}
      {uncertainSections.length > 0 ? (
        <details className="rounded-md border border-line p-3 text-sm">
          <summary className="cursor-pointer">查看待核实的观察</summary>
          {uncertainSections.map((section) => (
            <div key={section.key} className="mt-3 space-y-2">
              <p className="font-medium">{sectionTitleOf(section)}</p>
              {section.claims.map((claim, index) => (
                <ClaimCard key={`${claim.id}-${index}`} claim={claim} />
              ))}
            </div>
          ))}
        </details>
      ) : null}

      <footer className="flex flex-col gap-2 text-[11px] text-ink-muted">
        <p>
          报告共 {claims.length} 条结论，其中事实 {factCount} 条、推测 {inferenceCount} 条、证据不足{' '}
          {insufficientCount} 条。
          {report.droppedClaims > 0
            ? `另有 ${report.droppedClaims} 条无法核对证据的结论已被丢弃。`
            : ''}
        </p>
        {report.limitations.length > 0 ? (
          <ul className="list-disc space-y-1 pl-5">
            {report.limitations.map((item, index) => (
              <li key={`${index}-${item.slice(0, 12)}`}>{item}</li>
            ))}
          </ul>
        ) : null}
        {report.usage ? (
          <p>
            {report.usage.sessionTotal ? '本任务' : '报告记录'} {report.usage.requests} 次请求
            {report.usage.missingUsage ? `，${report.usage.missingUsage} 次用量不明` : ''}
            {report.usage.requests > (report.usage.missingUsage ?? 0)
              ? `，已知输入 ${report.usage.promptTokens} / 输出 ${report.usage.completionTokens} tokens`
              : ''}
            {typeof report.usage.reasoningTokens === 'number'
              ? `，其中思考 ${report.usage.reasoningTokens}`
              : ''}
            {typeof report.usage.cachedTokens === 'number'
              ? `；缓存命中 ${report.usage.cachedTokens}（${Math.round(
                  (report.usage.cachedTokens / Math.max(report.usage.promptTokens, 1)) * 100,
                )}%）`
              : ''}
            。实际费用以供应商账单为准；Relation 不提供未经核对的费用估算。
          </p>
        ) : null}
      </footer>
    </div>
  )
}
