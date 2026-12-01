import { cn } from '@/lib/cn'
import { Badge, type BadgeTone } from '@/components/ui/Badge'
import { Tooltip } from '@/components/ui/Tooltip'

export type StatAccent = 'accent' | 'sage' | 'mist' | 'lilac' | 'amber'

const accentClass: Record<StatAccent, string> = {
  accent: 'bg-accent',
  sage: 'bg-sage',
  mist: 'bg-mist',
  lilac: 'bg-lilac',
  amber: 'bg-amber',
}

export interface StatTileProps {
  label: string
  value: string | number
  hint?: string
  /** 数值上方的小标签，例如「演示数据」。 */
  tag?: string
  tone?: 'default' | 'stage'
  badgeTone?: BadgeTone
  /** 指标色：为不同指标提供可区分的低饱和标识。 */
  accent?: StatAccent
  className?: string
}

export function StatTile({
  label,
  value,
  hint,
  tag,
  tone = 'default',
  badgeTone = 'neutral',
  accent,
  className,
}: StatTileProps) {
  const isStage = tone === 'stage'
  return (
    <div
      className={cn(
        'relative flex flex-col gap-1.5 overflow-hidden rounded-lg border px-4 py-3.5',
        isStage ? 'border-stage-line bg-stage-raised' : 'border-line bg-surface',
        className,
      )}
    >
      {accent && !isStage ? (
        <span
          aria-hidden="true"
          className={cn('absolute inset-y-3 left-0 w-[3px] rounded-full', accentClass[accent])}
        />
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <span
          className={cn(
            'inline-flex items-center gap-1.5 text-xs',
            isStage ? 'text-stage-muted' : 'text-ink-muted',
          )}
        >
          {accent && !isStage ? (
            <span
              aria-hidden="true"
              className={cn('size-1.5 rounded-full opacity-80', accentClass[accent])}
            />
          ) : null}
          {label}
        </span>
        {tag ? (
          <Badge
            tone={badgeTone}
            className={isStage ? 'border-stage-line bg-stage-line/50 text-stage-muted' : undefined}
          >
            {tag}
          </Badge>
        ) : null}
      </div>
      <span
        className={cn(
          'font-serif text-2xl leading-none tabular-nums',
          isStage ? 'text-stage-ink' : 'text-ink',
        )}
      >
        {value}
      </span>
      {hint ? (
        <span className={cn('text-[11px]', isStage ? 'text-stage-muted' : 'text-ink-muted')}>
          {hint}
        </span>
      ) : null}
    </div>
  )
}

export interface MetricProps {
  label: string
  value: string
  tooltip?: string
  tone?: 'default' | 'stage'
}

export function Metric({ label, value, tooltip, tone = 'default' }: MetricProps) {
  const isStage = tone === 'stage'
  const content = (
    <span
      className={cn(
        'border-b border-dotted pb-px',
        isStage ? 'border-stage-line text-stage-muted' : 'border-line-strong text-ink-muted',
      )}
    >
      {label}
    </span>
  )
  return (
    <div className="flex items-baseline justify-between gap-3">
      {tooltip ? <Tooltip label={tooltip}>{content}</Tooltip> : content}
      <span
        className={cn(
          'text-[13px] font-medium tabular-nums',
          isStage ? 'text-stage-ink' : 'text-ink',
        )}
      >
        {value}
      </span>
    </div>
  )
}
