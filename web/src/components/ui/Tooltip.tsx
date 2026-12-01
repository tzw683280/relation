import { useId } from 'react'
import type { ReactNode } from 'react'

import { cn } from '@/lib/cn'

export interface TooltipProps {
  label: string
  children: ReactNode
  side?: 'top' | 'bottom'
  className?: string
}

/**
 * 轻量提示：hover 与键盘聚焦均可见；trigger 通过 aria-describedby 关联提示文本。
 * 提示内容仅用于补充说明，关键信息必须在界面正文中可见。
 */
export function Tooltip({ label, children, side = 'top', className }: TooltipProps) {
  const id = useId()
  return (
    <span className={cn('group relative inline-flex', className)}>
      <span aria-describedby={id} className="inline-flex">
        {children}
      </span>
      <span
        role="tooltip"
        id={id}
        className={cn(
          'pointer-events-none absolute left-1/2 z-40 w-max max-w-[240px] -translate-x-1/2 rounded-md bg-ink px-2.5 py-1.5 text-center text-[11px] leading-snug text-ink-inverse opacity-0 shadow-pop transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100',
          side === 'top' ? 'bottom-[calc(100%+6px)]' : 'top-[calc(100%+6px)]',
        )}
      >
        {label}
      </span>
    </span>
  )
}
