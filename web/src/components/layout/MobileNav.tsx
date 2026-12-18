import { Link, useLocation } from 'react-router-dom'

import { Icon } from '@/components/ui/Icon'
import { mobilePrimaryNav, primaryNavForPath, routes } from '@/constants/navigation'
import { useTodoBadgeStore } from '@/features/todos/store'
import { cn } from '@/lib/cn'

export function MobileNav() {
  const path = primaryNavForPath(useLocation().pathname)
  const uncompleted = useTodoBadgeStore((state) => state.uncompleted)
  return (
    <nav
      aria-label="移动端主导航"
      className="glass-nav fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t pb-[env(safe-area-inset-bottom)] lg:hidden"
    >
      {mobilePrimaryNav.map((item) => {
        const active = path === item.to || (!item.end && path.startsWith(`${item.to}/`))
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex flex-col items-center gap-1 py-2.5 text-[11px] transition-colors',
              active ? 'font-semibold text-accent' : 'text-ink-muted',
            )}
          >
            <span className="relative">
              <Icon name={item.icon} size={19} />
              {item.to === routes.contacts && uncompleted > 0 ? (
                <span
                  className="absolute -top-0.5 -right-1 size-1.5 rounded-full bg-accent"
                  aria-label="有未完成待办"
                />
              ) : null}
            </span>
            {item.label}
          </Link>
        )
      })}
    </nav>
  )
}
