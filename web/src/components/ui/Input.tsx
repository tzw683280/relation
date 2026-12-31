import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ComponentPropsWithRef, ReactNode } from 'react'

import { cn } from '@/lib/cn'
import { Icon, type IconName } from '@/components/ui/Icon'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'

const controlBase =
  'field-inset w-full rounded-md border text-ink placeholder:text-ink-muted transition-[border-color,box-shadow,background-color] duration-150 ease-[var(--ease-soft)] focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/12 disabled:cursor-not-allowed disabled:bg-surface-muted disabled:text-ink-muted'

interface FieldChromeProps {
  label?: string
  hint?: string
  error?: string
  optional?: boolean
  id: string
  describedBy?: string
  children: ReactNode
}

function FieldChrome({
  label,
  hint,
  error,
  optional,
  id,
  describedBy,
  children,
}: FieldChromeProps) {
  return (
    <div className="flex flex-col gap-1.5">
      {label ? (
        <label htmlFor={id} className="text-[13px] font-medium text-ink-soft">
          {label}
          {optional ? <span className="ml-1 text-ink-muted">（可选）</span> : null}
        </label>
      ) : null}
      {children}
      {error ? (
        <p id={describedBy} className="flex items-center gap-1 text-xs text-danger">
          <Icon name="alert" size={13} />
          {error}
        </p>
      ) : hint ? (
        <p id={describedBy} className="text-xs text-ink-muted">
          {hint}
        </p>
      ) : null}
    </div>
  )
}

export interface InputProps extends Omit<ComponentPropsWithRef<'input'>, 'size'> {
  label?: string
  hint?: string
  error?: string
  optional?: boolean
  leadingIcon?: IconName
}

export function Input({
  label,
  hint,
  error,
  optional,
  leadingIcon,
  id,
  className,
  ...rest
}: InputProps) {
  const autoId = useId()
  const inputId = id ?? autoId
  const describedBy = hint || error ? `${inputId}-desc` : undefined

  return (
    <FieldChrome
      label={label}
      hint={hint}
      error={error}
      optional={optional}
      id={inputId}
      describedBy={describedBy}
    >
      <div className="relative">
        {leadingIcon ? (
          <Icon
            name={leadingIcon}
            size={17}
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-muted"
          />
        ) : null}
        <input
          id={inputId}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={cn(
            controlBase,
            'h-10 px-3 text-sm',
            leadingIcon && 'pl-9',
            error ? 'border-danger' : 'border-line',
            className,
          )}
          {...rest}
        />
      </div>
    </FieldChrome>
  )
}

export interface TextareaProps extends ComponentPropsWithRef<'textarea'> {
  label?: string
  hint?: string
  error?: string
  optional?: boolean
}

export function Textarea({ label, hint, error, optional, id, className, ...rest }: TextareaProps) {
  const autoId = useId()
  const textareaId = id ?? autoId
  const describedBy = hint || error ? `${textareaId}-desc` : undefined

  return (
    <FieldChrome
      label={label}
      hint={hint}
      error={error}
      optional={optional}
      id={textareaId}
      describedBy={describedBy}
    >
      <textarea
        id={textareaId}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={cn(
          controlBase,
          'min-h-24 resize-y px-3 py-2 text-sm leading-relaxed',
          error ? 'border-danger' : 'border-line',
          className,
        )}
        {...rest}
      />
    </FieldChrome>
  )
}

export interface SelectProps extends ComponentPropsWithRef<'select'> {
  label?: string
  hint?: string
  error?: string
  optional?: boolean
}

export function Select({
  label,
  hint,
  error,
  optional,
  id,
  className,
  children,
  ...rest
}: SelectProps) {
  const autoId = useId()
  const selectId = id ?? autoId
  const popup = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<{
    field: HTMLSelectElement
    rect: DOMRect
    active: number
  } | null>(null)
  const field = menu?.field
  const options = field ? Array.from(field.options) : []
  const open = (target: HTMLSelectElement) => {
    if (target.disabled || !target.options.length) return
    target.focus()
    setMenu({ field: target, rect: target.getBoundingClientRect(), active: target.selectedIndex })
  }
  const choose = (index: number) => {
    const field = document.getElementById(selectId)
    if (
      !(field instanceof HTMLSelectElement) ||
      field.disabled ||
      !options[index] ||
      options[index].matches(':disabled')
    )
      return
    setMenu(null)
    field.focus()
    if (index === field.selectedIndex) return
    field.selectedIndex = index
    field.dispatchEvent(new Event('change', { bubbles: true }))
  }
  useEffect(() => {
    if (!field) return
    const close = (event: Event) => {
      if (event.target !== field && !popup.current?.contains(event.target as Node)) setMenu(null)
    }
    document.addEventListener('pointerdown', close, true)
    document.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', close, true)
      document.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [field])
  useEffect(() => {
    popup.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [menu])
  const rect = menu?.rect
  const above =
    rect && window.innerHeight - rect.bottom < 260 && rect.top > window.innerHeight - rect.bottom
  const width = rect && Math.min(window.innerWidth - 20, Math.max(216, rect.width))
  const describedBy = hint || error ? `${selectId}-desc` : undefined

  return (
    <FieldChrome
      label={label}
      hint={hint}
      error={error}
      optional={optional}
      id={selectId}
      describedBy={describedBy}
    >
      <div className="relative">
        <select
          id={selectId}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={cn(
            'select-glass h-10 w-full cursor-pointer appearance-none truncate rounded-md pr-9 pl-3 text-sm text-ink transition-[border-color,box-shadow,background-color] duration-150 ease-[var(--ease-soft)] focus:outline-none disabled:cursor-not-allowed disabled:text-ink-muted enabled:hover:border-accent/50',
            error ? 'border-danger' : undefined,
            className,
          )}
          {...rest}
          aria-expanded={!!menu}
          aria-controls={menu ? autoId + '-menu' : undefined}
          aria-activedescendant={menu ? autoId + '-option-' + menu.active : undefined}
          onMouseDown={(event) => {
            if (event.button !== 0) return
            event.preventDefault()
            if (menu) setMenu(null)
            else open(event.currentTarget)
          }}
          onBlur={() => setMenu(null)}
          onKeyDown={(event) => {
            const key = event.key
            if (key === 'Tab') {
              setMenu(null)
              return
            }
            if (
              !['ArrowDown', 'ArrowUp', 'Enter', ' ', 'Escape', 'Home', 'End', 'F4'].includes(key)
            ) {
              if (menu) setMenu(null)
              return
            }
            if (key === 'Escape' && !menu) return
            event.preventDefault()
            event.stopPropagation()
            if (key === 'Escape') {
              setMenu(null)
              return
            }
            if (!menu) {
              open(event.currentTarget)
              return
            }
            if (key === 'Enter' || key === ' ' || key === 'F4') {
              choose(menu.active)
              return
            }
            const step = key === 'ArrowDown' || key === 'Home' ? 1 : -1
            let index = key === 'Home' ? -1 : key === 'End' ? options.length : menu.active
            do {
              index += step
            } while (options[index]?.matches(':disabled'))
            if (options[index]) setMenu({ ...menu, active: index })
          }}
        >
          {children}
        </select>
        {menu && rect && width && !rest.disabled
          ? createPortal(
              <div
                ref={popup}
                role="listbox"
                tabIndex={-1}
                id={autoId + '-menu'}
                aria-label={label ?? rest['aria-label'] ?? '选择选项'}
                onMouseDown={(e) => e.preventDefault()}
                style={{
                  width,
                  transformOrigin: above ? 'bottom' : 'top',
                  left: Math.max(10, Math.min(rect.left, window.innerWidth - width - 10)),
                  top: above ? undefined : rect.bottom + 5,
                  bottom: above ? window.innerHeight - rect.top + 5 : undefined,
                  maxHeight: Math.min(
                    320,
                    (above ? rect.top : window.innerHeight - rect.bottom) - 12,
                  ),
                }}
                className="select-menu fixed z-[120] overflow-y-auto overscroll-contain glass-strong pop-panel rounded-lg p-1.5 text-sm text-ink"
              >
                <LiquidIndicator value={String(menu.active)} />
                {options.map((opt, i) => {
                  const disabled = opt.matches(':disabled')
                  const group = opt.closest('optgroup')
                  return (
                    <Fragment key={i}>
                      {group && group.firstElementChild === opt && (
                        <div className="relative z-[1] px-3 pt-3 pb-1 text-xs text-ink-muted">
                          {group.label}
                        </div>
                      )}
                      <div
                        id={autoId + '-option-' + i}
                        role="option"
                        tabIndex={-1}
                        aria-selected={opt.selected}
                        aria-disabled={disabled}
                        data-active={menu.active === i}
                        onMouseEnter={() => {
                          if (!disabled) setMenu({ ...menu, active: i })
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            choose(i)
                          }
                        }}
                        onClick={(event) => {
                          event.stopPropagation()
                          choose(i)
                        }}
                        className={cn(
                          'option-row relative z-[1] flex items-center justify-between gap-2 px-3 py-2.5 break-words transition-colors',
                          disabled
                            ? 'cursor-not-allowed text-ink-muted opacity-60'
                            : 'cursor-pointer',
                          opt.selected && 'font-medium',
                        )}
                      >
                        <span className="min-w-0 break-all">{opt.label}</span>
                        {opt.selected && <span aria-hidden>✓</span>}
                      </div>
                    </Fragment>
                  )
                })}
              </div>,
              document.body,
            )
          : null}
        <Icon
          name="chevronRight"
          size={16}
          className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 rotate-90 text-ink-muted"
        />
      </div>
    </FieldChrome>
  )
}
