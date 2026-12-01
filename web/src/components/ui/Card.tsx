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
  sage: 'border-sage-line/70 bg-sage-soft/50',
  mist: 'border-mist-line/70 bg-mist-soft/50',
  lilac: 'border-lilac-line/70 bg-lilac-soft/50',
  amber: 'border-amber-line/70 bg-amber-soft/50',
} as const

export function Card({ interactive, tone = 'default', className, children, ...rest }: CardProps) {
  return (
    <div
      className={cn(
        'rounded-lg border',
        toneClass[tone],
        interactive &&
          'transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:border-line-strong hover:shadow-card',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  )
}
