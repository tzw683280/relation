import type { ComponentPropsWithRef } from 'react'

import { cn } from '@/lib/cn'
import { Icon, type IconName } from '@/components/ui/Icon'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'stage'
export type ButtonSize = 'sm' | 'md' | 'lg'

const base =
  'inline-flex items-center justify-center gap-2 rounded-md font-medium whitespace-nowrap transition-[background-color,border-color,color,box-shadow] duration-150 disabled:pointer-events-none disabled:opacity-45'

const variantClass: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-on-accent shadow-card hover:bg-accent-hover active:translate-y-px',
  secondary:
    'border border-line-strong bg-surface text-ink hover:border-ink-muted hover:bg-surface-muted active:translate-y-px',
  ghost: 'text-ink-soft hover:bg-surface-muted hover:text-ink',
  danger:
    'border border-danger/30 bg-danger-soft text-danger hover:border-danger/50 hover:bg-danger/15',
  stage: 'bg-gold text-on-gold hover:brightness-108 active:translate-y-px',
}

const sizeClass: Record<ButtonSize, string> = {
  sm: 'h-8 px-3 text-[13px]',
  md: 'h-10 px-4 text-sm',
  lg: 'h-11 px-5 text-[15px]',
}

export interface ButtonProps extends ComponentPropsWithRef<'button'> {
  variant?: ButtonVariant
  size?: ButtonSize
  leadingIcon?: IconName
  trailingIcon?: IconName
  fullWidth?: boolean
}

export function Button({
  variant = 'primary',
  size = 'md',
  leadingIcon,
  trailingIcon,
  fullWidth,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(base, variantClass[variant], sizeClass[size], fullWidth && 'w-full', className)}
      {...rest}
    >
      {leadingIcon ? <Icon name={leadingIcon} size={size === 'sm' ? 15 : 17} /> : null}
      {children}
      {trailingIcon ? <Icon name={trailingIcon} size={size === 'sm' ? 15 : 17} /> : null}
    </button>
  )
}

/** 与 Button 视觉一致的外链/路由链接容器（配合 React Router 的 Link 使用）。 */
export function linkButtonClass(
  variant: ButtonVariant = 'primary',
  size: ButtonSize = 'md',
  className?: string,
): string {
  return cn(base, variantClass[variant], sizeClass[size], className)
}
