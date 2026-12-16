import type { ComponentPropsWithRef } from 'react'

import { cn } from '@/lib/cn'

export interface CardProps extends ComponentPropsWithRef<'div'> {
  /** 可点击/可悬停的卡片（例如联系人条目）。 */
  interactive?: boolean
  /** 表面色调：默认、弱化、舞台，以及四种功能辅助色。 */
  tone?: 'default' | 'muted' | 'stage' | 'sage' | 'mist' | 'lilac' | 'amber'
}

const toneClass = {
  default: 'border-line bg-surface',
  muted: 'border-line bg-surface-muted',
  stage: 'border-stage-line bg-stage-raised',
  sage: 'border-line bg-surface',
  mist: 'border-line bg-surface',
  lilac: 'border-line bg-surface',
  amber: 'border-line bg-surface',
} as const

export function Card({ interactive, tone = 'default', className, children, ...rest }: CardProps) {
  return (
    <div
      className={cn(
        'rounded-lg border shadow-card',
        toneClass[tone],
        interactive &&
          'transition-[border-color,box-shadow,transform] duration-200 ease-[var(--ease-soft)] hover:-translate-y-px hover:border-line-strong hover:shadow-raised',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  )
}
