import { cn } from '@/lib/cn'
import { assetUrl } from '@/lib/assets'
import { Avatar, type AvatarSize } from '@/components/common/Avatar'

/**
 * 全局联系人身份头像。
 *
 * 所有出现「具体联系人」的界面都应使用这个组件，而不是各自拼 <img>：
 * - 统一处理地址解析（本机 QQ 头像令牌、微信远程头像）、加载失败、默认头像与尺寸；
 * - 平台严格隔离：地址只来自该联系人自身，组件不做任何跨平台/同名匹配或缓存复用；
 * - 微信缺失头像时回退首字，QQ 缺失头像时回退统一中性图标；
 * - 平台角标让「同名不同平台」在视觉上可区分。
 */

export type ContactPlatform = 'wechat' | 'qq' | 'file' | 'unknown'

export interface ContactAvatarProps {
  /** 联系人显示名：仅用于兜底首字与无障碍描述。 */
  name: string
  /** 该联系人自己的头像地址；不传或加载失败才使用兜底。 */
  avatarUrl?: string | null
  /** 联系人来源平台（contacts.source，例如 wechat / qq / file）。 */
  platform?: string | null
  size?: AvatarSize
  /** 群聊等非个人主体。 */
  isGroup?: boolean
  /** 是否显示平台角标；身份区与列表建议开启。 */
  showPlatformBadge?: boolean
  /** 头像外圈细环：用于身份区。 */
  ring?: boolean
  className?: string
}

function normalizePlatform(value: string | null | undefined): ContactPlatform {
  if (value === 'wechat' || value === 'qq' || value === 'file') return value
  return 'unknown'
}

const badgeText: Record<ContactPlatform, string> = {
  wechat: '微',
  qq: 'Q',
  file: '档',
  unknown: '',
}

const badgeSize: Record<AvatarSize, string> = {
  xs: 'size-3 text-[7px]',
  sm: 'size-3.5 text-[8px]',
  md: 'size-4 text-[9px]',
  lg: 'size-4 text-[9px]',
  xl: 'size-5 text-[10px]',
  '2xl': 'size-6 text-[11px]',
}

export function ContactAvatar({
  name,
  avatarUrl,
  platform,
  size = 'md',
  isGroup,
  showPlatformBadge = false,
  ring,
  className,
}: ContactAvatarProps) {
  const resolved = normalizePlatform(platform)
  const src = assetUrl(avatarUrl ?? null)

  return (
    <span className={cn('relative inline-flex shrink-0', className)}>
      <Avatar
        name={name}
        src={src}
        size={size}
        isGroup={isGroup}
        ring={ring}
        fallback={resolved === 'qq' ? 'neutral' : 'initial'}
      />
      {showPlatformBadge && resolved !== 'unknown' && !isGroup ? (
        <span
          aria-hidden="true"
          className={cn(
            'absolute -right-0.5 -bottom-0.5 inline-flex items-center justify-center rounded-full border border-line bg-surface font-semibold text-ink-muted',
            badgeSize[size],
          )}
        >
          {badgeText[resolved]}
        </span>
      ) : null}
    </span>
  )
}
