import type { ComponentPropsWithRef } from 'react'

import { cn } from '@/lib/cn'
import { Icon, type IconName } from '@/components/ui/Icon'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'glass' | 'danger' | 'stage'
export type ButtonSize = 'sm' | 'md' | 'lg'

const base =
  'inline-flex items-center justify-center gap-2 rounded-md font-medium whitespace-nowrap transition-[background-color,border-color,color,box-shadow,transform] duration-150 ease-[var(--ease-soft)] active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45'

const variantClass: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-on-accent shadow-card hover:bg-accent-hover',
  secondary:
    'border border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-muted',
  ghost: 'text-ink-soft hover:bg-surface-muted hover:text-ink',
  glass: 'glass-chip text-ink hover:brightness-102',
  danger:
    'border border-danger/25 bg-danger-soft text-danger hover:border-danger/40 hover:bg-danger/12',
  stage: 'bg-gold text-on-gold hover:brightness-106',
}

const sizeClass: Record<ButtonSize, string> = {
  sm: 'h-8 px-3.5 text-[13px]',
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
