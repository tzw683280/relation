import { cn } from '@/lib/cn'
import { Icon, type IconName } from '@/components/ui/Icon'
import { useThemeStore, type ThemePreference } from '@/features/theme/store'

const themeOptions: ReadonlyArray<{ value: ThemePreference; label: string; icon: IconName }> = [
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '深色', icon: 'moon' },
  { value: 'system', label: '跟随系统', icon: 'monitor' },
]

export interface ThemeSwitcherProps {
  size?: 'sm' | 'md'
  /** 是否显示文字标签；顶部工具栏使用纯图标，设置页显示文字。 */
  showLabels?: boolean
  className?: string
}

/** 外观主题切换：浅色 / 深色 / 跟随系统，偏好保存在本机。 */
export function ThemeSwitcher({ size = 'sm', showLabels = false, className }: ThemeSwitcherProps) {
  const preference = useThemeStore((state) => state.preference)
  const setPreference = useThemeStore((state) => state.setPreference)

  return (
    <div
      role="group"
      aria-label="外观主题"
      className={cn(
        'inline-flex items-center gap-0.5 rounded-md border border-line bg-surface-muted p-0.5',
        className,
      )}
    >
      {themeOptions.map((option) => {
        const active = preference === option.value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            aria-label={option.label}
            title={option.label}
            onClick={() => setPreference(option.value)}
            className={cn(
              'inline-flex items-center justify-center gap-1.5 rounded-sm font-medium whitespace-nowrap transition-colors',
              size === 'sm' ? 'h-7 px-2 text-[11px]' : 'h-8 px-2.5 text-[12px]',
              active
                ? 'bg-surface text-ink shadow-card'
                : 'text-ink-muted hover:text-ink-soft',
            )}
          >
            <Icon name={option.icon} size={size === 'sm' ? 14 : 15} />
            {showLabels ? <span>{option.label}</span> : null}
          </button>
        )
      })}
    </div>
  )
}
