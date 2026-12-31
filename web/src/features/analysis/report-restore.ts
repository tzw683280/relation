import {
  cloudSectionTitles,
  normalizeRadar,
  relationRadarAxes,
  type CloudReportContent,
  type ReportClaim,
  type ReportSection,
} from '@/features/analysis/cloud-analysis'

const PLACEHOLDER_OVERVIEW = [
  '本次记录暂不足以确认关系结论',
  '以下是本轮保留的分区结论',
  '模型未提供总体概况',
]

const PLACEHOLDER_CLAIM =
  /不足以得出可靠结论|现有报告不足以得出可靠结论|当前聊天记录不足以得出可靠结论/

function isPlaceholderClaim(claim: ReportClaim, sectionKey: string): boolean {
  return claim.id === `${sectionKey}-insufficient` || PLACEHOLDER_CLAIM.test(claim.conclusion)
}

function usefulClaims(section: ReportSection): ReportClaim[] {
  return section.claims
    .filter((claim) => !isPlaceholderClaim(claim, section.key))
    .map((claim) =>
      claim.judgement === 'insufficient_evidence' && claim.conclusion.trim()
        ? { ...claim, judgement: 'inference' as const }
        : claim,
    )
}

function recoveredOverview(report: CloudReportContent, sections: ReportSection[]): string {
  const lines = [
    report.narrative,
    report.changeSummary,
    report.highlights,
    ...sections.flatMap((section) => section.claims.map((claim) => claim.conclusion)),
  ].filter((item): item is string => Boolean(item?.trim()))
  return lines.slice(0, 6).join('\n')
}

/** 旧报告只在本地恢复展示：不改已保存内容，也不重新调用模型。 */
export function restoreReportForDisplay(report: CloudReportContent): CloudReportContent {
  const sections = report.sections
    .map((section) => ({
      ...section,
      title: section.title || cloudSectionTitles[section.key] || section.key,
      claims: usefulClaims(section),
    }))
    .filter((section) => section.claims.length > 0)

  const overviewHidden = PLACEHOLDER_OVERVIEW.some((item) => report.overview.includes(item))
  const overview =
    overviewHidden && recoveredOverview(report, sections)
      ? recoveredOverview(report, sections)
      : report.overview

  const radar = report.radar?.length ? normalizeRadar(report.radar) : []

  return {
    ...report,
    overview,
    sections,
    ...(radar.length ? { radar } : {}),
    ...(report.narrative ? { narrative: report.narrative } : {}),
  }
}

export function radarSeriesOf(report: CloudReportContent) {
  const radar = report.radar?.length ? report.radar : []
  return Object.fromEntries(
    relationRadarAxes.map((axis) => {
      const found = radar.find((item) => item.key === axis.key)
      return [axis.key, found?.score ?? null]
    }),
  ) as Record<string, number | null>
}
