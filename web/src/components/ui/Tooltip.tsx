import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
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
  const [anchor, setAnchor] = useState<Element | null>(null)
  return (
    <>
      <button
        type="button"
        className={cn('inline-flex cursor-help text-left', className)}
        aria-describedby={anchor ? id : undefined}
        onPointerEnter={(e) => setAnchor(e.currentTarget)}
        onPointerLeave={(e) => {
          if (!e.currentTarget.matches(':focus-visible')) setAnchor(null)
        }}
        onFocus={(e) => setAnchor(e.currentTarget)}
        onBlur={() => setAnchor(null)}
        onClick={(e) => setAnchor(e.currentTarget)}
        onKeyDown={(e) => {
          if (anchor && e.key === 'Escape') {
            e.stopPropagation()
            setAnchor(null)
          }
        }}
      >
        {children}
      </button>
      {anchor && (
        <FloatingTip id={id} anchor={anchor} side={side}>
          {label}
        </FloatingTip>
      )}
    </>
  )
}

export function FloatingTip({
  anchor,
  side = 'top',
  id,
  children,
}: {
  anchor: Element
  side?: 'top' | 'bottom'
  id?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const position = () => {
      const r = anchor.getBoundingClientRect()
      const h = node.offsetHeight
      const below = side === 'bottom' ? r.bottom + h + 10 < innerHeight : r.top < h + 12
      const x = r.left + (r.width - node.offsetWidth) / 2
      node.style.left = Math.max(8, Math.min(innerWidth - node.offsetWidth - 8, x)) + 'px'
      node.style.top =
        Math.max(8, Math.min(innerHeight - h - 8, below ? r.bottom + 8 : r.top - h - 8)) + 'px'
    }
    position()
    window.addEventListener('scroll', position, true)
    window.addEventListener('resize', position)
    return () => {
      window.removeEventListener('scroll', position, true)
      window.removeEventListener('resize', position)
    }
  }, [anchor, side, children])
  return createPortal(
    <div
      role="tooltip"
      ref={ref}
      id={id}
      className="glass-strong pop-panel fixed pointer-events-none z-[130] w-max max-w-[min(18rem,90vw)] rounded-md px-3 py-2 text-xs leading-relaxed text-ink"
    >
      {children}
    </div>,
    document.body,
  )
}
