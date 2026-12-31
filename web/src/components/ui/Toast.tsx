import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import type { ReactNode } from 'react'

import { cn } from '@/lib/cn'
import { AppError, errorCodes } from '@/lib/errors'
import { Icon, type IconName } from '@/components/ui/Icon'

export type ToastTone = 'info' | 'success' | 'warn' | 'danger'

export interface ToastInput {
  title: string
  description?: string
  taskId?: string
  action?: { label: string; run: () => void }
  tone?: ToastTone
}

interface ToastItem extends ToastInput {
  id: number
}

interface ToastApi {
  show: (input: ToastInput) => void
  dismiss: (id: number) => void
}

const ToastContext = createContext<ToastApi | null>(null)

const toneStyle: Record<ToastTone, { icon: IconName; className: string }> = {
  info: { icon: 'info', className: 'text-ink-soft' },
  success: { icon: 'check', className: 'text-success' },
  warn: { icon: 'alert', className: 'text-warn' },
  danger: { icon: 'alert', className: 'text-danger' },
}

let nextToastId = 1

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([])

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const show = useCallback(
    (input: ToastInput) => {
      const id = nextToastId++
      setItems((prev) =>
        [
          ...prev.filter(
            (item) =>
              item.taskId !== input.taskId ||
              item.title !== input.title ||
              item.description !== input.description ||
              (item.tone ?? 'info') !== (input.tone ?? 'info'),
          ),
          { ...input, id },
        ].slice(-4),
      )
      window.setTimeout(() => dismiss(id), 4800)
    },
    [dismiss],
  )

  const api = useMemo<ToastApi>(() => ({ show, dismiss }), [show, dismiss])

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        role="region"
        aria-label="通知"
        className="pointer-events-none fixed inset-x-0 bottom-28 z-[60] flex flex-col items-center gap-2 px-4 lg:right-6 lg:bottom-6 lg:left-auto lg:items-end lg:px-0"
      >
        {items.map((item) => {
          const tone = item.tone ?? 'info'
          const style = toneStyle[tone]
          return (
            <div
              key={item.id}
              role="status"
              aria-live="polite"
              className="pointer-events-auto flex w-full max-w-sm items-start gap-3 glass-strong rounded-lg px-4 py-3 animate-fade-up"
            >
              <Icon name={style.icon} size={17} className={cn('mt-0.5', style.className)} />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <p className="text-[13px] font-medium text-ink">{item.title}</p>
                {item.description ? (
                  <p className="text-xs text-ink-muted text-pretty">{item.description}</p>
                ) : null}
                {item.action && (
                  <button
                    type="button"
                    className="self-start text-sm font-medium text-accent hover:underline"
                    onClick={() => {
                      dismiss(item.id)
                      item.action?.run()
                    }}
                  >
                    {item.action.label}
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => dismiss(item.id)}
                aria-label="关闭通知"
                className="-mt-1 -mr-1 inline-flex size-7 items-center justify-center rounded-md text-ink-muted hover:bg-surface-muted hover:text-ink"
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          )
        })}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast(): ToastApi {
  const context = useContext(ToastContext)
  if (!context) {
    throw new AppError({
      code: errorCodes.unknown,
      message: 'useToast 必须在 ToastProvider 内使用',
    })
  }
  return context
}
