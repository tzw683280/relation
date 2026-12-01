import type { ReactNode } from 'react'

import { cn } from '@/lib/cn'
import { Icon, type IconName } from '@/components/ui/Icon'

export interface EmptyStateProps {
  icon?: IconName
  title: string
  description: string
  action?: ReactNode
  footnote?: string
  tone?: 'default' | 'stage'
  className?: string
}

export function EmptyState({
  icon = 'file',
  title,
  description,
  action,
  footnote,
  tone = 'default',
  className,
}: EmptyStateProps) {
  const isStage = tone === 'stage'
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed px-6 py-12 text-center',
        isStage ? 'border-stage-line bg-stage-raised/40' : 'border-line-strong bg-surface/60',
        className,
      )}
    >
      <span
        className={cn(
          'inline-flex size-12 items-center justify-center rounded-full border shadow-card',
          isStage
            ? 'border-stage-line bg-stage-line/60 text-stage-muted'
            : 'border-line bg-gradient-to-br from-accent-soft via-surface to-mist-soft text-ink-soft',
        )}
      >
        <Icon name={icon} size={21} />
      </span>
      <div className="flex max-w-md flex-col gap-1.5">
        <p className={cn('font-serif text-base', isStage ? 'text-stage-ink' : 'text-ink')}>
          {title}
        </p>
        <p
          className={cn('text-[13px] text-pretty', isStage ? 'text-stage-muted' : 'text-ink-muted')}
        >
          {description}
        </p>
      </div>
      {action ? <div className="mt-1 flex flex-wrap justify-center gap-2">{action}</div> : null}
      {footnote ? (
        <p
          className={cn('mt-1 text-[11px]', isStage ? 'text-stage-muted/80' : 'text-ink-muted/80')}
        >
          {footnote}
        </p>
      ) : null}
    </div>
  )
}
