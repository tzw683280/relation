import { useEffect } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'

import { cn } from '@/lib/cn'
import { mobileMoreNav, mobilePrimaryNav, routes } from '@/constants/navigation'
import { useUiStore } from '@/store/useUiStore'
import { useTodoBadgeStore } from '@/features/todos/store'
import { Icon } from '@/components/ui/Icon'
import { Dialog } from '@/components/ui/Dialog'
import { BrandMark } from '@/components/layout/Sidebar'
import { ThemeSwitcher } from '@/components/layout/ThemeSwitcher'

export function MobileNav() {
  const location = useLocation()
  const navigate = useNavigate()
  const open = useUiStore((state) => state.mobileNavOpen)
  const setOpen = useUiStore((state) => state.setMobileNavOpen)
  const uncompletedTodos = useTodoBadgeStore((state) => state.uncompleted)

  useEffect(() => {
    setOpen(false)
  }, [location.pathname, setOpen])

  return (
    <>
      <nav
        aria-label="移动端主导航"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md lg:hidden"
      >
        <div className="grid grid-cols-6">
          {mobilePrimaryNav.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cn(
                  'flex flex-col items-center gap-1 py-2.5 text-[10px] transition-colors',
                  isActive ? 'text-accent' : 'text-ink-muted hover:text-ink-soft',
                )
              }
            >
              {({ isActive }) => (
                <>
                  <span className="relative">
                    <Icon
                      name={item.icon}
                      size={20}
                      className={isActive ? 'text-accent' : undefined}
                    />
                    {item.to === routes.todos && uncompletedTodos > 0 ? (
                      <>
                        <span
                          className="absolute -top-0.5 -right-1 size-1.5 rounded-full bg-danger"
                          aria-hidden="true"
                        />
                        <span className="sr-only">有未完成待办</span>
                      </>
                    ) : null}
                  </span>
                  <span className={cn(isActive && 'font-medium')}>{item.label}</span>
                </>
              )}
            </NavLink>
          ))}
          <button
            type="button"
            onClick={() => setOpen(true)}
            aria-haspopup="dialog"
            aria-expanded={open}
            className="flex flex-col items-center gap-1 py-2.5 text-[10px] text-ink-muted transition-colors hover:text-ink-soft"
          >
            <Icon name="more" size={20} />
            <span>更多</span>
          </button>
        </div>
      </nav>

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="更多功能"
        description="设置与理解模块"
        size="sm"
      >
        <div className="flex items-center gap-2.5 pb-4">
          <BrandMark className="size-8" />
          <div className="flex flex-col">
            <span className="text-sm font-medium text-ink">本地优先 · 私密运行</span>
            <span className="text-[11px] text-ink-muted">数据默认不出设备</span>
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 border-b border-line pb-4">
          <div className="flex flex-col">
            <span className="text-sm font-medium text-ink">外观主题</span>
            <span className="text-[11px] text-ink-muted">保存在本机，不影响账号与数据</span>
          </div>
          <ThemeSwitcher size="md" />
        </div>
        <ul className="flex flex-col gap-1 pt-3">
          {mobileMoreNav.map((item) => (
            <li key={item.to}>
              <button
                type="button"
                onClick={() => {
                  void navigate(item.to)
                }}
                className="flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-surface-muted"
              >
                <Icon name={item.icon} size={18} className="text-ink-muted" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-[13px] font-medium text-ink">{item.label}</span>
                  <span className="text-[11px] text-ink-muted">{item.description}</span>
                </span>
                <Icon name="chevronRight" size={14} className="text-ink-muted" />
              </button>
            </li>
          ))}
        </ul>
      </Dialog>
    </>
  )
}
