import { NavLink } from 'react-router-dom'

import { cn } from '@/lib/cn'
import { env } from '@/lib/env'
import { navGroups, navItems, routes } from '@/constants/navigation'
import { useVaultStore } from '@/store/useVaultStore'
import { useTodoBadgeStore } from '@/features/todos/store'
import { Badge } from '@/components/ui/Badge'
import { Icon } from '@/components/ui/Icon'

const storageCopy = {
  loading: { label: '本地存储初始化中', tone: 'outline' as const },
  ready: { label: '本地存储已就绪', tone: 'success' as const },
  error: { label: '本地存储不可用', tone: 'warn' as const },
}

export function BrandMark({ className }: { className?: string }) {
  return (
    <svg
      width="30"
      height="30"
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect x="1" y="1" width="30" height="30" rx="9" fill="var(--color-accent)" />
      <circle cx="13" cy="13" r="4.4" stroke="var(--color-on-accent)" strokeWidth="1.5" />
      <circle cx="19" cy="19" r="4.4" stroke="var(--color-on-accent)" strokeWidth="1.5" />
      <path d="M15.6 15.6 17 17" stroke="var(--color-on-accent)" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

export function Sidebar() {
  const storageStatus = useVaultStore((state) => state.status)
  const storage = storageCopy[storageStatus]
  const uncompletedTodos = useTodoBadgeStore((state) => state.uncompleted)

  return (
    <aside className="sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-line bg-surface/70 px-3 py-4 lg:flex">
      <div className="flex items-center gap-2.5 px-2 pb-5">
        <BrandMark />
        <div className="flex min-w-0 flex-col">
          <span className="text-[15px] font-semibold tracking-[0.08em] text-ink">
            {env.appName}
          </span>
          <span className="text-[11px] text-ink-muted">本地优先 · 私密运行</span>
        </div>
      </div>

      <nav aria-label="主导航" className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto">
        {navGroups.map((group) => (
          <div key={group.id} className="flex flex-col gap-1">
            <span className="px-3 pb-1 text-[10px] font-semibold tracking-[0.18em] text-ink-muted/80 uppercase">
              {group.label}
            </span>
            {navItems
              .filter((item) => item.group === group.id)
              .map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end}
                  className={({ isActive }) =>
                    cn(
                      'group relative flex items-start gap-2.5 rounded-md px-3 py-2 transition-colors',
                      isActive
                        ? 'bg-accent-soft text-accent'
                        : 'text-ink-soft hover:bg-surface-muted hover:text-ink',
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      <Icon
                        name={item.icon}
                        size={18}
                        className={cn('mt-0.5', isActive ? 'text-accent' : 'text-ink-muted')}
                      />
                      <span className="flex min-w-0 flex-col">
                        <span className="flex items-center gap-1.5 text-[13px] leading-5 font-medium">
                          {item.label}
                          {item.to === routes.todos && uncompletedTodos > 0 ? (
                            <>
                              <span
                                className="size-1.5 rounded-full bg-danger"
                                aria-hidden="true"
                              />
                              <span className="sr-only">有未完成待办</span>
                            </>
                          ) : null}
                        </span>
                        <span className="truncate text-[11px] leading-4 text-ink-muted">
                          {item.description}
                        </span>
                      </span>
                    </>
                  )}
                </NavLink>
              ))}
          </div>
        ))}
      </nav>

      <div className="mt-4 flex flex-col gap-2 border-t border-line pt-3">
        {env.demoMode ? (
          <div className="flex items-center gap-2 px-2">
            <Badge tone="warn" dot>
              演示模式
            </Badge>
            <span className="text-[11px] text-ink-muted">不请求网络</span>
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-[11px] text-ink-muted">
          <span className="inline-flex items-center gap-1.5">
            <Icon name="lock" size={13} />
            {storage.label}
          </span>
          <Badge tone={storage.tone}>本机</Badge>
        </div>
      </div>
    </aside>
  )
}
