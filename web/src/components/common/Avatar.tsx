import { useState } from 'react'

import { cn } from '@/lib/cn'
import { Icon } from '@/components/ui/Icon'

/**
 * 统一头像基元。
 *
 * - 真实头像优先：加载失败才回退首字 / 中性图标，绝不用默认头像覆盖真实头像；
 * - 地址变化时自动重试（记录失败的具体地址，而不是布尔标记）；
 * - 尺寸、圆角、浅色/深色背景适配全部走设计令牌，不写死颜色；
 * - 只依赖浏览器自身缓存，不重复请求同一地址。
 */

/** 低饱和中性底色：避免彩色头像墙，色彩只做细微区分。 */
const AVATAR_TONES = [
  'bg-accent-soft text-accent',
  'bg-mist-soft text-mist',
  'bg-surface-sunken text-ink-soft',
  'bg-amber-soft text-amber',
  'bg-surface-muted text-ink-muted',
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

export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl'

export interface AvatarProps {
  name: string
  /** 真实头像地址；为空或加载失败时退回首字/群聊图标，不使用虚构图片。 */
  src?: string | null
  size?: AvatarSize
  shape?: 'circle' | 'square'
  /** 群聊等非个人主体使用图标代替首字。 */
  isGroup?: boolean
  /** 缺失头像时的兜底：微信等沿用首字，QQ 使用统一中性图标。 */
  fallback?: 'initial' | 'neutral'
  tone?: 'default' | 'stage'
  /** 头像外圈细环：用于身份区与选中态。 */
  ring?: boolean
  className?: string
}

const sizeClass: Record<AvatarSize, string> = {
  xs: 'size-6 text-[10px]',
  sm: 'size-8 text-xs',
  md: 'size-10 text-sm',
  lg: 'size-12 text-base',
  xl: 'size-16 text-xl',
  '2xl': 'size-20 text-2xl',
}

const iconSize: Record<AvatarSize, number> = {
  xs: 12,
  sm: 15,
  md: 17,
  lg: 19,
  xl: 24,
  '2xl': 28,
}

export function Avatar({
  name,
  src,
  size = 'md',
  shape = 'circle',
  isGroup,
  fallback = 'initial',
  tone = 'default',
  ring,
  className,
}: AvatarProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  // 记录失败的具体地址，换头像后自动重试，无需在 effect 里同步重置状态。
  const failed = Boolean(src) && failedSrc === src

  const rounding = shape === 'circle' ? 'rounded-full' : 'rounded-md'
  const ringClass = ring ? 'ring-1 ring-line-strong ring-offset-2 ring-offset-canvas' : undefined

  if (src && !failed) {
    return (
      <img
        // key 跟随地址：地址变化时重新挂载，避免复用上一位联系人的图片。
        key={src}
        src={src}
        alt=""
        aria-hidden="true"
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(src)}
        className={cn(
          'avatar-fade shrink-0 bg-surface-muted object-cover',
          sizeClass[size],
          rounding,
          ringClass,
          className,
        )}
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
        ringClass,
        tone === 'stage' ? 'bg-stage-line/70 text-stage-ink' : toneOf(name),
        className,
      )}
    >
      {isGroup ? (
        <Icon name="users" size={iconSize[size]} />
      ) : fallback === 'neutral' ? (
        <Icon name="user" size={iconSize[size]} />
      ) : (
        initialsOf(name)
      )}
    </span>
  )
}
