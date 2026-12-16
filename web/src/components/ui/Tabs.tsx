import { useRef } from 'react'
import type { KeyboardEvent } from 'react'

import { cn } from '@/lib/cn'

export interface TabItem<T extends string = string> {
  readonly value: T
  readonly label: string
  readonly count?: number
  readonly disabled?: boolean
}

export interface TabsProps<T extends string = string> {
  items: ReadonlyArray<TabItem<T>>
  value: T
  onChange: (value: T) => void
  label: string
  /** 用于生成 tab/panel 的 id 前缀，同一页面多个 Tabs 时需区分。 */
  idPrefix: string
  className?: string
}

/**
 * 无障碍 Tabs：箭头键 / Home / End 切换，roving tabindex，
 * 通过 `tabPanelProps(idPrefix, value)` 关联面板。
 */
export function Tabs<T extends string>({
  items,
  value,
  onChange,
  label,
  idPrefix,
  className,
}: TabsProps<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([])

  const focusAt = (index: number) => {
    const item = items[index]
    if (!item) return
    refs.current[index]?.focus()
    if (!item.disabled) onChange(item.value)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      focusAt((index + 1) % items.length)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      focusAt((index - 1 + items.length) % items.length)
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusAt(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusAt(items.length - 1)
    }
  }

  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn(
        'inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-full bg-surface-muted p-1',
        className,
      )}
    >
      {items.map((item, index) => {
        const selected = item.value === value
        return (
          <button
            key={item.value}
            ref={(node) => {
              refs.current[index] = node
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${item.value}`}
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${item.value}`}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            onClick={() => onChange(item.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              'inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium whitespace-nowrap transition-colors duration-150',
              selected
                ? 'bg-surface text-ink shadow-card'
                : 'text-ink-muted hover:text-ink-soft disabled:opacity-45',
            )}
          >
            {item.label}
            {typeof item.count === 'number' ? (
              <span
                className={cn(
                  'text-[11px] tabular-nums',
                  selected ? 'text-ink-muted' : 'text-ink-muted/80',
                )}
              >
                {item.count}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

export function tabPanelProps(idPrefix: string, value: string) {
  return {
    role: 'tabpanel' as const,
    id: `${idPrefix}-panel-${value}`,
    'aria-labelledby': `${idPrefix}-tab-${value}`,
    tabIndex: 0,
  }
}
