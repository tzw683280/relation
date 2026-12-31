import {
  cloudSectionTitles,
  relationRadarAxes,
  type CloudReportContent,
  type RelationRadarScore,
  type ReportClaim,
} from '@/features/analysis/cloud-analysis'
import { restoreReportForDisplay } from '@/features/analysis/report-restore'
import { loadArchive } from '@/features/archive/cloud'
import type { ArchiveStageRecord } from '@/features/archive/types'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { listReports, type CloudReport } from '@/features/reports/cloud'
import { loadStyle } from '@/features/style/cloud'
import type { StyleProfile } from '@/features/style/types'
import { assetUrl } from '@/lib/assets'
import { env } from '@/lib/env'

export type ReportExportKind = 'history' | 'stage' | 'integrated'
export type ReportExportFormat = 'html' | 'pdf'

export interface ReportExportOptions {
  anonymous: boolean
  includeAvatar: boolean
  includeQuotes: boolean
}

export interface ExportableReport {
  id: string
  title: string
  kind: ReportExportKind
  createdAt: string
  contactId: string | null
  content: CloudReportContent | null
}

export interface ReportQuote {
  sender: string
  timeLabel: string
  text: string
}

export interface ReportPortrait {
  title: string
  lines: string[]
}

export interface ReportTimelineItem {
  timeLabel: string
  title: string
  summary: string
  important: boolean
}

export interface ReportComparisonItem {
  label: string
  before: string
  after: string
}

export interface PreparedReport {
  id: string
  title: string
  kind: ReportExportKind
  kindLabel: string
  createdAt: string
  headline: string
  overview: string
  changeSummary?: string
  highlights?: string
  strengths?: string
  problems?: string
  advice?: string
  narrative?: string
  rangeLabel: string
  messageCount: number
  radar: RelationRadarScore[]
  timeline: ReportTimelineItem[]
  portraits: ReportPortrait[]
  sections: Array<{ title: string; claims: Array<{ conclusion: string; note?: string }> }>
  quotes: ReportQuote[]
  comparison: ReportComparisonItem[]
  limitations: string[]
}

export interface PreparedReportExport {
  fileTitle: string
  generatedAt: string
  contact: {
    name: string
    remark: string | null
    platformLabel: string
    isGroup: boolean
    avatarDataUrl: string | null
  }
  reports: PreparedReport[]
}

const KIND_LABEL: Record<ReportExportKind, string> = {
  history: '历史报告',
  stage: '阶段报告',
  integrated: '整合报告',
}

const PLATFORM_LABEL: Record<string, string> = {
  wechat: '微信',
  qq: 'QQ',
  file: '文件导入',
}

const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i

export function isCloudReportContent(value: unknown): value is CloudReportContent {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<CloudReportContent>
  return record.version === 2 && Array.isArray(record.sections) && typeof record.scope === 'object'
}

function formatStamp(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function classifyReport(report: CloudReport, stages: ArchiveStageRecord[]): ReportExportKind {
  if (report.reportKind === 'integrated') return 'integrated'
  if (stages.some((stage) => stage.reportId === report.id)) return 'stage'
  return 'history'
}

function sectionLines(content: CloudReportContent, keys: string[]): string[] {
  return content.sections
    .filter((section) => keys.includes(section.key))
    .flatMap((section) => section.claims.map((claim) => claim.conclusion.trim()).filter(Boolean))
}

function collectQuotes(content: CloudReportContent, anonymous: boolean): ReportQuote[] {
  const seen = new Set<string>()
  const quotes: ReportQuote[] = []
  for (const section of content.sections) {
    for (const claim of section.claims) {
      for (const item of claim.evidence) {
        if (!item.text.trim() || seen.has(item.messageId)) continue
        seen.add(item.messageId)
        quotes.push({
          sender: anonymous ? (item.sender === '我' ? '我' : '对方') : item.sender,
          timeLabel: item.timeLabel,
          text: item.text,
        })
      }
    }
  }
  return quotes.slice(0, 24)
}

function portraitsOf(
  content: CloudReportContent,
  style: StyleProfile | null,
  anonymous: boolean,
): ReportPortrait[] {
  const portraits: ReportPortrait[] = []
  if (style?.summary.trim()) {
    portraits.push({
      title: anonymous ? '对方表达风格' : '对方人物画像',
      lines: [style.summary.trim()],
    })
  }
  const styleLines = [
    ...(style?.communication ?? []).map((item) => item.text),
    ...(style?.language ?? []).map((item) => item.text),
  ].filter(Boolean)
  if (styleLines.length) portraits.push({ title: '沟通与表达习惯', lines: styleLines.slice(0, 8) })
  const bothSides = sectionLines(content, ['communication', 'emotion', 'interaction', 'needs'])
  if (bothSides.length) portraits.push({ title: '双方沟通与互动', lines: bothSides.slice(0, 10) })
  const strengths = sectionLines(content, ['strengths'])
  if (strengths.length)
    portraits.push({ title: '沟通中的优势与不足', lines: strengths.slice(0, 8) })
  return portraits
}

function timelineOf(
  content: CloudReportContent,
  stage?: ArchiveStageRecord | null,
): ReportTimelineItem[] {
  const items: ReportTimelineItem[] = []
  for (const claim of content.sections.find((section) => section.key === 'turning_points')
    ?.claims ?? []) {
    items.push({
      timeLabel: claim.evidence[0]?.timeLabel ?? '',
      title: claim.conclusion,
      summary: claim.note ?? '',
      important: true,
    })
  }
  for (const claim of content.sections.find((section) => section.key === 'stages')?.claims ?? []) {
    items.push({
      timeLabel: claim.evidence[0]?.timeLabel ?? '',
      title: claim.conclusion,
      summary: claim.note ?? '',
      important: false,
    })
  }
  for (const event of stage?.changeSummary?.events ?? []) {
    items.push({
      timeLabel: event.at ? formatStamp(event.at) : '',
      title: event.title,
      summary: event.summary,
      important: Boolean(event.important),
    })
  }
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = item.title
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function comparisonOf(
  current: CloudReportContent,
  previous: CloudReportContent | null,
  stage?: ArchiveStageRecord | null,
): ReportComparisonItem[] {
  const items: ReportComparisonItem[] = []
  if (current.changeSummary?.trim()) {
    items.push({
      label: '关系变化',
      before: previous?.overview || previous?.headline || '',
      after: current.changeSummary.trim(),
    })
  }
  if (stage?.changeSummary?.summary?.trim()) {
    items.push({
      label: '阶段变化',
      before: '',
      after: stage.changeSummary.summary.trim(),
    })
  }
  const previousRadar = previous?.radar ?? []
  for (const axis of relationRadarAxes) {
    const now = current.radar?.find((item) => item.key === axis.key)
    const before = previousRadar.find((item) => item.key === axis.key)
    if (now?.score == null && before?.score == null) continue
    if (before?.score == null && now?.previousScore == null) continue
    const beforeScore = before?.score ?? now?.previousScore
    if (beforeScore == null || now?.score == null) continue
    items.push({
      label: axis.label,
      before: String(beforeScore),
      after: String(now.score),
    })
  }
  return items
}

function prepareOne(
  report: ExportableReport,
  content: CloudReportContent,
  options: ReportExportOptions,
  style: StyleProfile | null,
  previous: CloudReportContent | null,
  stage?: ArchiveStageRecord | null,
): PreparedReport {
  const restored = restoreReportForDisplay(content)
  const range = [formatStamp(restored.scope.firstAt), formatStamp(restored.scope.lastAt)]
    .filter(Boolean)
    .join(' ~ ')
  return {
    id: report.id,
    title: report.title,
    kind: report.kind,
    kindLabel: KIND_LABEL[report.kind],
    createdAt: formatStamp(report.createdAt) || formatStamp(restored.model.generatedAt),
    headline: restored.headline,
    overview: restored.overview,
    ...(restored.changeSummary ? { changeSummary: restored.changeSummary } : {}),
    ...(restored.highlights ? { highlights: restored.highlights } : {}),
    ...(restored.strengths ? { strengths: restored.strengths } : {}),
    ...(restored.problems ? { problems: restored.problems } : {}),
    ...(restored.advice ? { advice: restored.advice } : {}),
    ...(restored.narrative ? { narrative: restored.narrative } : {}),
    rangeLabel: range,
    messageCount: restored.scope.analyzedMessages || restored.scope.totalMessages,
    radar: restored.radar ?? [],
    timeline: timelineOf(restored, stage),
    portraits: portraitsOf(restored, style, options.anonymous),
    sections: restored.sections
      .map((section) => ({
        title: section.title || cloudSectionTitles[section.key] || section.key,
        claims: section.claims
          .map((claim: ReportClaim) => ({
            conclusion: claim.conclusion,
            ...(claim.note ? { note: claim.note } : {}),
          }))
          .filter((claim) => claim.conclusion.trim()),
      }))
      .filter((section) => section.claims.length > 0),
    quotes: options.includeQuotes ? collectQuotes(restored, options.anonymous) : [],
    comparison: comparisonOf(restored, previous, stage),
    limitations: restored.limitations.filter(Boolean),
  }
}

function sniffImageType(bytes: Uint8Array, fallback: string): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'image/webp'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)
    return 'image/gif'
  return /^image\/(?:png|jpeg|webp|gif)$/i.test(fallback) ? fallback : null
}

async function blobToDataUrl(blob: Blob): Promise<string | null> {
  if (blob.size > 2 * 1024 * 1024) return null
  const buffer = await blob.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  const type = sniffImageType(bytes, blob.type)
  if (!type) return null
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const dataUrl = `data:${type};base64,${btoa(binary)}`
  return SAFE_DATA_IMAGE.test(dataUrl) ? dataUrl : null
}

function isLocalApiUrl(url: string): boolean {
  if (url.startsWith('/api/')) return true
  if (env.apiBaseUrl && url.startsWith(env.apiBaseUrl)) return true
  return /https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\//i.test(url)
}

export async function loadAvatarDataUrl(
  avatarUrl: string | null | undefined,
  token: string,
): Promise<string | null> {
  const resolved = assetUrl(avatarUrl)
  if (!resolved) return null
  if (SAFE_DATA_IMAGE.test(resolved)) return resolved
  try {
    const response = await fetch(resolved, {
      headers: isLocalApiUrl(resolved) ? { authorization: `Bearer ${token}` } : undefined,
    })
    if (!response.ok) return null
    return blobToDataUrl(await response.blob())
  } catch {
    return null
  }
}

export async function listExportableReports(
  token: string,
  contactId: string,
): Promise<{ contact: CloudContactOverview | null; reports: ExportableReport[] }> {
  const [contacts, reports, archive] = await Promise.all([
    listContactOverview(token, undefined, contactId),
    listReports(token, 500, undefined, undefined, contactId),
    loadArchive(token, contactId).catch(() => ({ item: null, stages: [], orphanReports: [] })),
  ])
  const contact = contacts.find((item) => item.id === contactId) ?? null
  const stages = archive.stages
  const items: ExportableReport[] = reports
    .filter((report) => report.contactId === contactId)
    .map((report) => ({
      id: report.id,
      title: report.title,
      kind: classifyReport(report, stages),
      createdAt: report.createdAt,
      contactId: report.contactId,
      content: isCloudReportContent(report.content) ? report.content : null,
    }))
  for (const stage of stages) {
    if (stage.reportId && items.some((item) => item.id === stage.reportId)) continue
    if (!isCloudReportContent(stage.reportContent)) continue
    items.push({
      id: `stage:${stage.id}`,
      title: `阶段 ${stage.stageIndex} 报告`,
      kind: stage.kind === 'integrated' ? 'integrated' : 'stage',
      createdAt: stage.createdAt,
      contactId,
      content: stage.reportContent,
    })
  }
  items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  return { contact, reports: items }
}

export async function prepareReportExport(input: {
  token: string
  contact: CloudContactOverview
  reports: ExportableReport[]
  options: ReportExportOptions
}): Promise<PreparedReportExport> {
  const selected = input.reports.filter((report) => report.content)
  if (!selected.length) throw new Error('没有可导出的报告内容')
  const [archive, style] = await Promise.all([
    loadArchive(input.token, input.contact.id).catch(() => ({
      item: null,
      stages: [] as ArchiveStageRecord[],
      orphanReports: [],
    })),
    loadStyle(input.token, input.contact.id).catch(() => ({ item: null })),
  ])
  const avatarDataUrl =
    input.options.includeAvatar && !input.options.anonymous
      ? await loadAvatarDataUrl(input.contact.avatarUrl, input.token)
      : null
  const chronological = [...selected].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  )
  const prepared = selected.map((report) => {
    const index = chronological.findIndex((item) => item.id === report.id)
    const previous = index > 0 ? (chronological[index - 1]?.content ?? null) : null
    const stage =
      archive.stages.find((item) => item.reportId === report.id) ??
      (report.id.startsWith('stage:')
        ? archive.stages.find((item) => `stage:${item.id}` === report.id)
        : null)
    return prepareOne(
      report,
      report.content as CloudReportContent,
      input.options,
      style.item?.profile ?? null,
      previous,
      stage,
    )
  })
  const name = input.options.anonymous ? '匿名联系人' : input.contact.displayName
  return {
    fileTitle: `${name} · 关系报告`,
    generatedAt: formatStamp(Date.now()),
    contact: {
      name,
      remark: input.options.anonymous ? null : input.contact.remark,
      platformLabel: PLATFORM_LABEL[input.contact.source] ?? input.contact.source,
      isGroup: input.contact.kind === 'group',
      avatarDataUrl,
    },
    reports: prepared,
  }
}

export function reportKindLabel(kind: ReportExportKind): string {
  return KIND_LABEL[kind]
}
