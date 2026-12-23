import { cn } from '@/lib/cn'

export interface ProgressProps {
  value: number
  max?: number
  label?: string
  description?: string
  tone?: 'accent' | 'stage' | 'gold'
  className?: string
}

export function Progress({
  value,
  max = 100,
  label,
  description,
  tone = 'accent',
  className,
}: ProgressProps) {
  const safeMax = max <= 0 ? 100 : max
  const ratio = Math.min(1, Math.max(0, value / safeMax))
  const percent = Math.round(ratio * 100)

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {label || description ? (
        <div className="flex items-baseline justify-between gap-3">
          {label ? <span className="text-xs font-medium text-ink-soft">{label}</span> : null}
          <span className="text-[11px] tabular-nums text-ink-muted">
            {description ?? `${percent}%`}
          </span>
        </div>
      ) : null}
      <div
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label ?? '进度'}
        className="progress-track h-1.5 overflow-hidden rounded-full bg-surface-sunken"
      >
        <div
          className={cn(
            'h-full rounded-full transition-[width] duration-200 ease-soft',
            tone === 'accent' && 'bg-accent',
            tone === 'stage' && 'bg-stage-ink/70',
            tone === 'gold' && 'bg-gold',
          )}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  )
}
