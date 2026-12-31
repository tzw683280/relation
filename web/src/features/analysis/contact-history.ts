import { apiRequest } from '@/lib/api-client'
import type { AnalysisMemoryEntry, CloudReportContent } from './cloud-analysis'
import type { AnalysisSession } from './sessions'

type Source = {
  ids: string[]
  invalid: string[]
  memory: AnalysisMemoryEntry[]
  report: CloudReportContent
}

// These are historical observations, never fresh evidence for the pending range.
// Newest completed versions own overlapping units. Never re-send old transcripts.
export async function historyForReport(
  token: string,
  session: AnalysisSession,
): Promise<AnalysisMemoryEntry[]> {
  const snapshot = session.contactInput
  if (
    !session.contactId ||
    !snapshot?.profile ||
    snapshot.mode !== 'incremental' ||
    !snapshot.historicalAnalyzed
  )
    return []
  const { items } = await apiRequest<{ items: Source[] }>(
    `/api/v1/analysis/sessions/history/${session.id}?contactId=${session.contactId}`,
    { token },
  )
  const seen = new Set(snapshot.messageIds)
  const history: AnalysisMemoryEntry[] = []
  const excerpts = new Set<string>()
  for (const { ids, invalid, memory, report } of items) {
    if (report.scope.contactId !== session.contactId) throw new Error('历史报告归属不匹配。')
    const omitted = new Set(invalid)
    const valid = new Set(ids.filter((id) => !seen.has(id) && !omitted.has(id)))
    if (!valid.size) continue
    for (const unit of memory) {
      const slice = ids.slice(unit.from, unit.to)
      if (unit.skipped || !slice.some((id) => valid.has(id)) || slice.some((id) => omitted.has(id)))
        continue
      history.push({ ...unit, historical: true })
    }
    const examples: string[] = []
    const claims = report.sections.flatMap((section) =>
      section.claims.flatMap((claim) => {
        const refs = claim.evidence.map((e) => e.messageId).filter((id) => valid.has(id))
        if (claim.evidence.length > 0 && refs.length === 0 && valid.size !== ids.length) return []
        for (const e of claim.evidence) {
          if (!valid.has(e.messageId)) continue
          if (excerpts.size >= 6 || excerpts.has(e.messageId) || !e.text) continue
          excerpts.add(e.messageId)
          examples.push(`历史依据 [${e.messageId}] ${e.timeLabel} ${e.sender}：${e.text}`)
        }
        return [
          {
            id: claim.id,
            judgement: claim.judgement,
            conclusion: claim.conclusion,
            note: claim.note,
            evidenceMessageIds: refs,
          },
        ]
      }),
    )
    history.push({
      historical: true,
      from: 0,
      to: ids.length,
      fromAt: report.scope.firstAt,
      toAt: report.scope.lastAt,
      claims,
      observations: [
        report.headline,
        report.overview,
        report.changeSummary,
        report.narrative,
        ...(valid.size === ids.length ? report.limitations : []),
        ...examples,
      ].filter((item): item is string => Boolean(item)),
    })
    for (const id of valid) seen.add(id)
  }
  if (!history.length || seen.size - snapshot.messageIds.length < snapshot.historicalAnalyzed)
    throw new Error('未找到匹配的历史分析资料，请重新核对分析进度。')
  return history.sort((a, b) => (a.fromAt ?? 0) - (b.fromAt ?? 0))
}
