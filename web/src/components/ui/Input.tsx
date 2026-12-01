import { useId } from 'react'
import type { ComponentPropsWithRef, ReactNode } from 'react'

import { cn } from '@/lib/cn'
import { Icon, type IconName } from '@/components/ui/Icon'

const controlBase =
  'w-full rounded-md border bg-surface text-ink placeholder:text-ink-muted/75 transition-[border-color,box-shadow] duration-150 focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:bg-surface-muted disabled:text-ink-muted'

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
            error ? 'border-danger' : 'border-line-strong',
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
          error ? 'border-danger' : 'border-line-strong',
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
            controlBase,
            'h-10 appearance-none pr-9 pl-3 text-sm',
            error ? 'border-danger' : 'border-line-strong',
            className,
          )}
          {...rest}
        >
          {children}
        </select>
        <Icon
          name="chevronRight"
          size={16}
          className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 rotate-90 text-ink-muted"
        />
      </div>
    </FieldChrome>
  )
}
