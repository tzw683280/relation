import { useEffect, useState } from 'react'
import { reportPage, type CloudReport } from '@/features/reports/cloud'
import type { CloudReportContent } from '@/features/analysis/cloud-analysis'
import { fetchMessagesByIds } from '@/features/evidence/cloud'
import type { CloudContactOverview } from '@/features/import/cloud'
import { Button } from '@/components/ui/Button'

type Observation = {
  contact: CloudContactOverview
  ids: string[]
  heading: string
  text: string
  label: string
  period: string
}

// A quoted speaker establishes participation, not the subject of a personality judgement.
async function fromReport(
  token: string,
  report: CloudReport,
  contact: CloudContactOverview,
  self: boolean,
) {
  const content = report.content as Partial<CloudReportContent> | null
  const scope = content?.scope
  if (
    report.status !== 'completed' ||
    !Array.isArray(content?.sections) ||
    contact.needsReview ||
    (scope?.contactId && scope.contactId !== contact.id) ||
    (scope?.conversationId &&
      report.conversationId &&
      scope.conversationId !== report.conversationId)
  )
    return []
  const claims = content.sections.flatMap((section) =>
    Array.isArray(section?.claims)
      ? section.claims.flatMap((claim) => {
          if (!claim?.conclusion || !Array.isArray(claim.evidence)) return []
          const ids = [...new Set(claim.evidence.map((e) => e?.messageId).filter(Boolean))]
          return ids.length &&
            ids.every((id) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
            ? [{ claim, ids, heading: section.title }]
            : []
        })
      : [],
  )
  const { items } = await fetchMessagesByIds(
    token,
    claims.flatMap((c) => c.ids),
    contact.id,
    report.conversationId ?? scope?.conversationId,
  )
  const messages = new Map(items.map((m) => [m.id, m]))
  return claims.flatMap(({ claim, ids, heading }): Observation[] => {
    const refs = ids.flatMap((id) => messages.get(id) ?? [])
    if (refs.length !== ids.length || !refs.some((m) => m.senderIsSelf === self)) return []
    const dates = [...new Set(refs.map((m) => new Date(m.sentAt).getTime()))]
      .sort((a, b) => a - b)
      .map((t) => new Date(t).toLocaleDateString('zh-CN'))
    const period = dates[0] === dates.at(-1) ? dates[0]! : dates[0] + ' – ' + dates.at(-1)
    const label =
      claim.judgement === 'fact'
        ? '报告事实'
        : claim.judgement === 'inference'
          ? '报告推断'
          : '待观察'
    return [{ contact, ids, heading, text: claim.conclusion, label, period }]
  })
}

export function ReportObservations({
  token,
  platform,
  contacts,
  contactId,
  onOpen,
}: {
  token: string
  platform: 'wechat' | 'qq'
  contacts: CloudContactOverview[]
  contactId?: string
  onOpen: (item: Observation) => void
}) {
  const [rows, setRows] = useState<Observation[]>([])
  const [page, setPage] = useState(0)
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    const size = 4
    const timer = window.setTimeout(() => {
      void (async () => {
        const result = await reportPage(token, size, undefined, platform, contactId, size * page)
        const extra: Observation[] = []
        for (const report of result.items) {
          if (!active) return
          const owner = contacts.find((c) => c.id === report.contactId)
          if (!owner || (contactId && contactId !== owner.id)) continue
          extra.push(...(await fromReport(token, report, owner, !contactId)))
        }
        if (!active) return
        setRows((prev) => [
          ...new Map(
            [...prev, ...extra].map((r) => [JSON.stringify([r.contact.id, r.text, r.ids]), r]),
          ).values(),
        ])
        setMore(
          result.total == null ? result.items.length === size : (page + 1) * size < result.total,
        )
      })()
        .catch(() => {
          if (active) setFailed(true)
        })
        .finally(() => {
          if (active) setLoading(false)
        })
    }, 0)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [token, platform, contactId, contacts, page])
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium text-ink">报告中的相关互动</h3>
      <p className="text-xs text-ink-muted">
        按{contactId ? '对方' : '我的'}
        发言回查报告证据，保留当时的关系语境。群聊发言仅代表参与者，观察不会自动写入个人记忆。
      </p>
      {rows.length > 0 && (
        <div className="max-h-80 divide-y divide-line overflow-auto">
          {rows.map((row, i) => (
            <button
              type="button"
              key={i}
              onClick={() => onOpen(row)}
              className="block w-full rounded-md px-2 py-3 text-left text-sm text-ink-soft hover:bg-surface-muted"
            >
              <span className="mb-1 block text-xs text-ink-muted">
                {row.contact.displayName} · {row.period} · {row.heading} · {row.label}
              </span>
              {row.text} <span className="text-xs text-accent">查看 {row.ids.length} 条证据 ›</span>
            </button>
          ))}
        </div>
      )}
      {loading || failed || !rows.length ? (
        <p className="text-xs text-ink-muted">
          {loading
            ? '正在核对来源…'
            : failed
              ? '暂时无法核对报告证据。'
              : '当前报告中暂无可核对的相关发言。'}
        </p>
      ) : null}
      {more && !loading && !failed && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setLoading(true)
            setPage((p) => p + 1)
          }}
        >
          查看更早报告中的观察
        </Button>
      )}
    </section>
  )
}
