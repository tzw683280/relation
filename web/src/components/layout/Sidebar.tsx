import { Link, useLocation } from 'react-router-dom'

import { cn } from '@/lib/cn'
import { env } from '@/lib/env'
import { navItems, primaryNavForPath, routes } from '@/constants/navigation'
import { useVaultStore } from '@/store/useVaultStore'
import { useTodoBadgeStore } from '@/features/todos/store'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { Badge } from '@/components/ui/Badge'
import { Icon } from '@/components/ui/Icon'

const storageCopy = {
  loading: { label: '本地存储初始化中', tone: 'outline' as const },
  ready: { label: '本地存储已就绪', tone: 'success' as const },
  error: { label: '本地存储不可用', tone: 'warn' as const },
}

export function BrandMark({ className }: { className?: string }) {
  return (
    <img
      src="/relation-mark.png"
      alt=""
      width={30}
      height={30}
      draggable={false}
      aria-hidden="true"
      className={cn('size-[30px] shrink-0 select-none', className)}
    />
  )
}

export function Sidebar() {
  const storageStatus = useVaultStore((state) => state.status)
  const storage = storageCopy[storageStatus]
  const uncompletedTodos = useTodoBadgeStore((state) => state.uncompleted)
  const path = primaryNavForPath(useLocation().pathname)

  return (
    <aside className="glass-nav sticky top-3 z-20 m-3 hidden h-[calc(100dvh-1.5rem)] shrink-0 flex-col rounded-[22px] px-3 py-5 lg:flex">
      <div className="flex items-center gap-2.5 px-2 pb-7">
        <BrandMark />
        <div className="flex min-w-0 flex-col">
          <span className="text-[15px] font-semibold tracking-[0.06em] text-ink">
            {env.appName}
          </span>
          <span className="text-[11px] text-ink-muted">本地优先 · 私密运行</span>
        </div>
      </div>

      <nav
        aria-label="主导航"
        className="nav-track relative flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-1"
      >
        <LiquidIndicator value={path} />
        {navItems.map((item) => {
          const active = path === item.to || (!item.end && path.startsWith(`${item.to}/`))
          return (
            <Link
              key={item.to}
              to={item.to}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'relative flex shrink-0 items-center gap-3 rounded-full px-4 py-3 text-sm transition-colors',
                active
                  ? 'text-accent-hover font-semibold'
                  : 'text-ink-soft hover:bg-surface/50 hover:text-ink',
              )}
            >
              <Icon name={item.icon} size={19} />
              {item.label}
              {item.to === routes.contacts && uncompletedTodos > 0 ? (
                <span
                  className="ml-auto size-1.5 rounded-full bg-danger"
                  aria-label="有未完成待办"
                />
              ) : null}
            </Link>
          )
        })}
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
