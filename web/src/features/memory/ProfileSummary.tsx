import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Icon } from '@/components/ui/Icon'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { memoryConfidenceLabels, type MemoryProfile } from '@/features/memory/api'

export interface ProfileSummaryProps {
  title: string
  description: string
  profile: MemoryProfile | null
  emptyHint: string
  refining?: boolean
  onRefine?: () => void
  onOpenMemory?: (id: string) => void
}

/** 画像摘要：先给一句总体结论，再按类别列出最重要的记忆；详细内容在下方列表。 */
export function ProfileSummary({
  title,
  description,
  profile,
  emptyHint,
  refining,
  onRefine,
  onOpenMemory,
}: ProfileSummaryProps) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionHeading
          level={2}
          eyebrow="画像"
          title={title}
          description={description}
          actions={
            onRefine ? (
              <Button variant="secondary" size="sm" onClick={onRefine} disabled={refining}>
                <Icon name="spark" size={14} />
                {refining ? '整理中…' : '重新整理画像'}
              </Button>
            ) : null
          }
        />
      </div>

      {profile ? (
        <>
          <div className="rounded-lg border border-line bg-surface px-4 py-3.5 shadow-card">
            <p className="text-[15px] leading-6 font-medium text-ink">{profile.headline}</p>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
              <Badge tone="accent" size="sm">
                已确认 {profile.confirmed}
              </Badge>
              <Badge tone="amber" size="sm">
                待确认 {profile.pending}
              </Badge>
              <span>共 {profile.total} 条长期记忆</span>
            </div>
          </div>

          {profile.pendingItems.length > 0 ? (
            <div className="rounded-lg border border-amber-line bg-amber-soft/40 px-4 py-3">
              <p className="text-[12px] font-medium text-amber">需要你确认的信息</p>
              <ul className="mt-1.5 flex flex-col gap-1">
                {profile.pendingItems.map((item) => (
                  <li key={item.id} className="text-[13px] leading-5 text-ink-soft">
                    <button
                      type="button"
                      onClick={() => onOpenMemory?.(item.id)}
                      className="text-left underline-offset-2 hover:underline"
                    >
                      {item.content}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {profile.sections.length > 0 ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {profile.sections.map((section) => (
                <div
                  key={section.category}
                  className="rounded-lg border border-line bg-surface-muted/50 px-4 py-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-ink-soft">{section.label}</span>
                    <span className="text-[11px] text-ink-muted">{section.total} 条</span>
                  </div>
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {section.items.map((item) => (
                      <li
                        key={item.id}
                        className="flex items-start gap-1.5 text-[12.5px] leading-5 text-ink-soft"
                      >
                        <span
                          aria-hidden="true"
                          className={
                            item.status === 'confirmed'
                              ? 'mt-1.5 size-1.5 shrink-0 rounded-full bg-accent'
                              : 'mt-1.5 size-1.5 shrink-0 rounded-full bg-line-strong'
                          }
                        />
                        <button
                          type="button"
                          onClick={() => onOpenMemory?.(item.id)}
                          className="text-left underline-offset-2 hover:underline"
                        >
                          {item.content}
                          <span className="ml-2 text-xs text-ink-muted">
                            {memoryConfidenceLabels[item.confidence]}
                            {item.evidenceCount ? ` · ${item.evidenceCount} 条证据` : ''}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <div className="rounded-lg border border-dashed border-line bg-surface-muted/30 px-4 py-6 text-center text-[13px] text-ink-muted">
          {emptyHint}
        </div>
      )}
    </section>
  )
}
