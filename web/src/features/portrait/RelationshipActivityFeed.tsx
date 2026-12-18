import { useState, type Ref } from 'react'
import { Button } from '@/components/ui/Button'
import { Icon } from '@/components/ui/Icon'
import { cn } from '@/lib/cn'
import type { RelationshipActivity } from './relationship-activity'

const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
const pageSize = 6

export function RelationshipActivityFeed({
  sectionRef,
  items,
  filter,
  loading,
  warning,
  selected,
  highlighted,
  select,
  clearFilter,
  locate,
  onEvidence,
  onReport,
  availableReportIds,
}: {
  sectionRef: Ref<HTMLElement>
  items: RelationshipActivity[]
  filter: { label: string; ids: string[] } | null
  loading: boolean
  warning: string | null
  selected: string | null
  highlighted: string[]
  select: (activity: RelationshipActivity) => void
  clearFilter: () => void
  locate: (activity: RelationshipActivity) => void
  onEvidence: (ids: string[]) => void
  onReport: (id: string) => void
  availableReportIds: string[]
}) {
  const [limit, setLimit] = useState(pageSize)
  const matching = filter ? items.filter((item) => filter.ids.includes(item.id)) : items
  return (
    <section
      ref={sectionRef}
      aria-labelledby="relationship-activity-heading"
      className="min-w-0 scroll-mt-6 border-t border-line pt-4 2xl:border-t-0 2xl:border-l 2xl:pt-0 2xl:pl-5"
    >
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2
          id="relationship-activity-heading"
          className="text-lg font-semibold tracking-tight text-ink"
        >
          关系动态
        </h2>
        {filter ? (
          <Button size="sm" variant="ghost" onClick={clearFilter}>
            查看全部动态
          </Button>
        ) : null}
      </header>
      {filter ? (
        <p role="status" className="mb-3 text-xs text-ink-muted">
          当前筛选 · {filter.label} · {matching.length} 条
        </p>
      ) : null}
      {warning ? (
        <p role="status" className="mb-3 text-xs text-warn">
          {warning}
        </p>
      ) : null}
      {loading ? (
        <p role="status" className="text-sm text-ink-muted">
          正在核对已有报告和聊天证据…
        </p>
      ) : null}
      {!loading && !matching.length && !warning ? (
        <p className="rounded-lg bg-surface-muted px-4 py-3 text-sm text-ink-muted">
          {filter
            ? '这个维度暂时没有可回查的动态。'
            : '暂时没有足够的历史依据。已有报告或阶段分析记录且能回查证据时，会在这里显示。'}
        </p>
      ) : null}
      <div className="divide-y divide-line overflow-hidden rounded-lg border border-line empty:hidden 2xl:max-h-[min(60vh,620px)] 2xl:overflow-y-auto">
        {matching.slice(0, limit).map((item) => {
          const open = selected === item.id
          const period = date.formatRange(item.from, item.to)
          const reportId =
            item.reportId && availableReportIds.includes(item.reportId) ? item.reportId : null
          return (
            <article
              key={item.id}
              className={cn(
                'border-l-2 border-l-transparent bg-surface transition-colors',
                (highlighted.includes(item.id) || open) && 'border-l-[#ad778e] bg-[#faf2f5]',
              )}
            >
              <button
                type="button"
                onClick={() => select(item)}
                aria-expanded={open}
                className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-surface-muted"
              >
                <Icon name="clock" size={16} className="mt-0.5 shrink-0 text-[#93657a]" />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                    <span className="text-sm font-semibold text-ink">{item.title}</span>
                    <span className="text-xs text-ink-muted">{period}</span>
                  </span>
                  <span
                    className={cn(
                      'mt-1 block text-sm leading-relaxed text-ink-soft',
                      !open && 'line-clamp-1',
                    )}
                  >
                    {item.description}
                  </span>
                  <span className="mt-1.5 block text-xs text-ink-muted">
                    {item.category} · {item.direction} · {item.basis}
                  </span>
                </span>
              </button>
              <div className="flex flex-wrap items-center gap-1 pb-2 pl-10 pr-3">
                <Button size="sm" variant="ghost" onClick={() => onEvidence(item.evidence)}>
                  查看证据（{item.evidence.length}）
                </Button>
                {open ? (
                  <>
                    {reportId ? (
                      <Button size="sm" variant="ghost" onClick={() => onReport(reportId)}>
                        查看来源报告
                      </Button>
                    ) : null}
                    <Button size="sm" variant="ghost" onClick={() => locate(item)}>
                      在画像中查看
                    </Button>
                  </>
                ) : null}
              </div>
              {open ? <p className="px-4 pb-3 pl-10 text-xs text-ink-muted">{item.phase}</p> : null}
            </article>
          )
        })}
      </div>
      {matching.length > limit ? (
        <Button
          size="sm"
          variant="ghost"
          className="mt-2"
          onClick={() => setLimit((current) => current + pageSize)}
        >
          显示更早的动态
        </Button>
      ) : null}
    </section>
  )
}
