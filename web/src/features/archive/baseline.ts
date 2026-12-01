import type { CloudReportContent, ReportClaim } from '@/features/analysis/cloud-analysis'
import type { ArchiveBaseline } from '@/features/archive/types'

/**
 * 从首次关系分析报告中提取结构化基线。
 * 只使用报告中已经生成并保存的结论与证据，不额外调用模型，也不补充报告里没有的内容。
 */

const JUDGEMENT_LABEL: Record<string, string> = {
  fact: '事实',
  inference: '推测',
  insufficient_evidence: '证据不足',
}

function claimsOf(content: CloudReportContent, keys: string[]): ReportClaim[] {
  return content.sections
    .filter((section) => keys.includes(section.key))
    .flatMap((section) => section.claims)
}

function line(claim: ReportClaim): string {
  return `${JUDGEMENT_LABEL[claim.judgement] ?? '推测'}：${claim.conclusion}`
}

/** 主动性相关表述优先抽取；没有相关表述时退回互动模式原文，不臆造。 */
const INITIATIVE_PATTERN = /主动|发起|先开口|回应|回复|已读|冷淡|热情|关心/

function evidenceIdsOf(claims: ReportClaim[]): string[] {
  const ids = new Set<string>()
  for (const claim of claims) {
    for (const evidence of claim.evidence) ids.add(evidence.messageId)
  }
  return [...ids]
}

export function buildBaseline(
  content: CloudReportContent,
  options: { contactName: string; reportId: string | null },
): ArchiveBaseline {
  const interaction = claimsOf(content, ['interaction', 'patterns'])
  const communication = claimsOf(content, ['communication'])
  const emotion = claimsOf(content, ['emotion'])
  const needs = claimsOf(content, ['needs', 'investment'])
  const conflicts = claimsOf(content, ['conflicts'])
  const turning = claimsOf(content, ['turning_points', 'stages', 'events'])
  const allClaims = content.sections.flatMap((section) => section.claims)

  const initiativeLines = interaction.filter((claim) => INITIATIVE_PATTERN.test(claim.conclusion))
  const events = turning.slice(0, 12).map((claim) => ({
    title: claim.conclusion.slice(0, 60),
    time: claim.evidence[0]?.timeLabel ?? '时间未标注',
    summary: line(claim),
  }))

  const stateParts = [content.headline, content.overview].filter((item) => item?.trim())
  const currentState = stateParts.join(' ').slice(0, 800)

  return {
    version: 1,
    contactName: options.contactName,
    createdAt: new Date().toISOString(),
    sourceReportId: options.reportId,
    analyzedMessages: content.scope.analyzedMessages,
    firstAt: content.scope.firstAt,
    lastAt: content.scope.lastAt,
    interaction: interaction.map(line),
    initiative: (initiativeLines.length > 0 ? initiativeLines : interaction).map(line),
    style: communication.map(line),
    emotion: emotion.map(line),
    needs: needs.map(line),
    mismatches: conflicts.map(line),
    events,
    currentState,
    evidenceIds: evidenceIdsOf(allClaims).slice(0, 500),
    limitations: content.limitations ?? [],
  }
}
