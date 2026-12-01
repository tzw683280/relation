import { useState } from 'react'

import { cn } from '@/lib/cn'
import { Icon } from '@/components/ui/Icon'

const AVATAR_TONES = [
  'bg-accent-soft text-accent',
  'bg-warn-soft text-warn',
  'bg-surface-sunken text-ink-soft',
  'bg-success-soft text-success',
  'bg-danger-soft text-danger',
] as const

function initialsOf(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '?'
  if (/^[\u3400-\u9fff]/.test(trimmed)) return trimmed.slice(0, 1)
  const parts = trimmed.split(/\s+/)
  if (parts.length > 1) {
    return `${parts[0]?.slice(0, 1) ?? ''}${parts[1]?.slice(0, 1) ?? ''}`.toUpperCase()
  }
  return trimmed.slice(0, 2).toUpperCase()
}

function toneOf(name: string): string {
  let hash = 0
  for (const char of name) hash = (hash + char.codePointAt(0)!) % 997
  return AVATAR_TONES[hash % AVATAR_TONES.length] ?? AVATAR_TONES[0]
}

export interface AvatarProps {
  name: string
  /** 真实头像地址；为空或加载失败时退回首字/群聊图标，不使用虚构图片。 */
  src?: string | null
  size?: 'sm' | 'md' | 'lg' | 'xl'
  shape?: 'circle' | 'square'
  /** 群聊等非个人主体使用图标代替首字。 */
  isGroup?: boolean
  tone?: 'default' | 'stage'
  className?: string
}

const sizeClass = {
  sm: 'size-8 text-xs',
  md: 'size-10 text-sm',
  lg: 'size-12 text-base',
  xl: 'size-16 text-xl',
} as const

export function Avatar({
  name,
  src,
  size = 'md',
  shape = 'circle',
  isGroup,
  tone = 'default',
  className,
}: AvatarProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  // 记录失败的具体地址，换头像后自动重试，无需在 effect 里同步重置状态。
  const failed = Boolean(src) && failedSrc === src

  const rounding = shape === 'circle' ? 'rounded-full' : 'rounded-md'

  if (src && !failed) {
    return (
      <img
        src={src}
        alt=""
        aria-hidden="true"
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(src)}
        className={cn('shrink-0 object-cover', sizeClass[size], rounding, className)}
      />
    )
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center font-medium select-none',
        sizeClass[size],
        rounding,
        tone === 'stage' ? 'bg-stage-line/70 text-stage-ink' : toneOf(name),
        className,
      )}
    >
      {isGroup ? <Icon name="users" size={size === 'xl' ? 24 : 17} /> : initialsOf(name)}
    </span>
  )
}
