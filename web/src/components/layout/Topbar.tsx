import { useLocation } from 'react-router-dom'

import { env } from '@/lib/env'
import { metaForPath } from '@/constants/navigation'
import { useAuthStore } from '@/features/auth/store'
import { useHelpStore } from '@/store/useHelpStore'
import { Badge } from '@/components/ui/Badge'
import { Icon } from '@/components/ui/Icon'
import { HelpDialog } from '@/components/layout/HelpDialog'
import { ThemeSwitcher } from '@/components/layout/ThemeSwitcher'

export function Topbar() {
  const location = useLocation()
  const meta = metaForPath(location.pathname)
  const authStatus = useAuthStore((state) => state.status)
  const user = useAuthStore((state) => state.user)
  const helpOpen = useHelpStore((state) => state.open)
  const helpSection = useHelpStore((state) => state.section)
  const openHelp = useHelpStore((state) => state.openHelp)
  const closeHelp = useHelpStore((state) => state.closeHelp)

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-canvas/88 backdrop-blur-md">
      <div className="flex h-14 items-center justify-between gap-3 px-4 sm:px-6 lg:px-10">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="text-[13px] font-medium text-ink lg:hidden">{meta.title}</span>
          <span className="hidden text-[11px] tracking-[0.16em] text-ink-muted uppercase lg:inline">
            {meta.subtitle}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {env.demoMode ? (
            <Badge tone="warn" dot className="hidden sm:inline-flex">
              演示数据
            </Badge>
          ) : null}

          {authStatus === 'authenticated' && user ? (
            <span
              className="inline-flex h-7 max-w-24 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-[11px] font-medium text-ink-soft sm:max-w-40"
              title="数据保存在本机"
            >
              <Icon name="users" size={13} className="text-ink-muted" />
              <span className="truncate">{user.username}</span>
            </span>
          ) : (
            <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-[11px] font-medium text-ink-muted">
              <Icon name="lock" size={13} className="text-ink-muted" />
              本机数据
            </span>
          )}

          <ThemeSwitcher className="hidden md:inline-flex" />

          <button
            type="button"
            aria-label="打开帮助与隐私说明"
            aria-haspopup="dialog"
            aria-expanded={helpOpen}
            onClick={() => openHelp('usage')}
            className="inline-flex size-8 items-center justify-center rounded-full border border-line bg-surface text-ink-muted transition-colors hover:border-line-strong hover:text-ink"
          >
            <Icon name="help" size={15} />
          </button>
        </div>
      </div>

      {helpOpen ? <HelpDialog section={helpSection} onClose={closeHelp} /> : null}
    </header>
  )
}
