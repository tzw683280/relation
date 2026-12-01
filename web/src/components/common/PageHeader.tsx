import type { ReactNode } from 'react'

import { cn } from '@/lib/cn'
import { Badge } from '@/components/ui/Badge'

export type PageAccent = 'accent' | 'mist' | 'sage' | 'lilac' | 'amber'

const eyebrowTone: Record<PageAccent, string> = {
  accent: 'text-accent',
  mist: 'text-mist',
  sage: 'text-sage',
  lilac: 'text-lilac',
  amber: 'text-amber',
}

const glowTone: Record<PageAccent, string> = {
  accent: 'bg-accent/12',
  mist: 'bg-mist/12',
  sage: 'bg-sage/12',
  lilac: 'bg-lilac/12',
  amber: 'bg-amber/12',
}

export interface PageHeaderProps {
  title: string
  description?: string
  eyebrow?: string
  actions?: ReactNode
  meta?: ReactNode
  /** 模块标识色：只影响眉题与背景柔光，不改变信息结构。 */
  accent?: PageAccent
  className?: string
}

export function PageHeader({
  title,
  description,
  eyebrow,
  actions,
  meta,
  accent,
  className,
}: PageHeaderProps) {
  return (
    <header className={cn('relative flex flex-col gap-3', className)}>
      {accent ? (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute -top-10 -right-8 size-44 rounded-full blur-3xl',
            glowTone[accent],
          )}
        />
      ) : null}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1.5">
          {eyebrow ? (
            <span
              className={cn(
                'text-[11px] font-semibold tracking-[0.16em] uppercase',
                accent ? eyebrowTone[accent] : 'text-accent',
              )}
            >
              {eyebrow}
            </span>
          ) : null}
          <h1 className="font-serif text-[26px] leading-tight text-ink sm:text-[30px]">{title}</h1>
          {description ? (
            <p className="max-w-2xl text-sm text-ink-muted text-pretty">{description}</p>
          ) : null}
        </div>
        {actions ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
      {meta ? <div className="flex flex-wrap items-center gap-2">{meta}</div> : null}
    </header>
  )
}

export interface DemoNoticeProps {
  /** 说明当前页面哪些内容为虚构样例。 */
  detail?: string
  className?: string
}

/** 演示模式全局标识：只要展示虚构数据，就必须出现。 */
export function DemoNotice({ detail, className }: DemoNoticeProps) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-warn/20 bg-warn-soft/70 px-3 py-2',
        className,
      )}
    >
      <Badge tone="warn" dot>
        演示数据
      </Badge>
      <p className="text-xs text-warn/90 text-pretty">
        {detail ??
          '当前为演示模式：页面中的联系人与统计均为虚构样例，不代表任何真实用户，也不会发起网络请求。'}
      </p>
    </div>
  )
}
