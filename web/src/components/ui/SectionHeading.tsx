import type { ReactNode } from 'react'

import { cn } from '@/lib/cn'

export interface SectionHeadingProps {
  title: string
  description?: string
  eyebrow?: string
  actions?: ReactNode
  level?: 2 | 3
  tone?: 'default' | 'stage'
  className?: string
}

export function SectionHeading({
  title,
  description,
  eyebrow,
  actions,
  level = 2,
  tone = 'default',
  className,
}: SectionHeadingProps) {
  const Heading = level === 2 ? 'h2' : 'h3'
  const isStage = tone === 'stage'
  return (
    <div className={cn('flex flex-wrap items-end justify-between gap-3', className)}>
      <div className="flex min-w-0 flex-col gap-1">
        {eyebrow ? (
          <span
            className={cn(
              'text-[11px] font-medium tracking-[0.12em] uppercase',
              isStage ? 'text-stage-muted' : 'text-ink-muted',
            )}
          >
            {eyebrow}
          </span>
        ) : null}
        <Heading
          className={cn(
            level === 2
              ? 'text-[17px] leading-snug font-semibold tracking-tight'
              : 'text-sm font-semibold',
            isStage ? 'text-stage-ink' : 'text-ink',
          )}
        >
          {title}
        </Heading>
        {description ? (
          <p
            className={cn(
              'max-w-2xl text-[13px] text-pretty',
              isStage ? 'text-stage-muted' : 'text-ink-muted',
            )}
          >
            {description}
          </p>
        ) : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  )
}
