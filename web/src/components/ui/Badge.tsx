import type { ComponentPropsWithRef } from 'react'

import { cn } from '@/lib/cn'

export type BadgeTone =
  | 'neutral'
  | 'accent'
  | 'success'
  | 'warn'
  | 'danger'
  | 'gold'
  | 'outline'
  | 'stage'
  | 'sage'
  | 'mist'
  | 'lilac'
  | 'amber'

const toneClass: Record<BadgeTone, string> = {
  neutral: 'bg-surface-muted text-ink-soft border-line',
  accent: 'bg-accent-soft text-accent border-accent-line',
  success: 'bg-success-soft text-success border-success/20',
  warn: 'bg-warn-soft text-warn border-warn/20',
  danger: 'bg-danger-soft text-danger border-danger/20',
  gold: 'bg-gold-soft text-gold border-gold/30',
  outline: 'bg-transparent text-ink-muted border-line-strong',
  stage: 'bg-stage-raised text-stage-ink border-stage-line',
  sage: 'bg-sage-soft text-sage border-sage-line/80',
  mist: 'bg-mist-soft text-mist border-mist-line/80',
  lilac: 'bg-lilac-soft text-lilac border-lilac-line/80',
  amber: 'bg-amber-soft text-amber border-amber-line/80',
}

export interface BadgeProps extends ComponentPropsWithRef<'span'> {
  tone?: BadgeTone
  dot?: boolean
  size?: 'sm' | 'md'
}

export function Badge({
  tone = 'neutral',
  dot,
  size = 'sm',
  className,
  children,
  ...rest
}: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border font-medium whitespace-nowrap',
        size === 'sm' ? 'px-2 py-0.5 text-[11px] leading-5' : 'px-2.5 py-1 text-xs',
        toneClass[tone],
        className,
      )}
      {...rest}
    >
      {dot ? <span className="size-1.5 rounded-full bg-current" aria-hidden="true" /> : null}
      {children}
    </span>
  )
}
