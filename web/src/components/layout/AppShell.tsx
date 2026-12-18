import { useEffect } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { Suspense } from 'react'

import { MobileNav } from '@/components/layout/MobileNav'
import { Sidebar } from '@/components/layout/Sidebar'
import { Topbar } from '@/components/layout/Topbar'
import { useAuthStore } from '@/features/auth/store'
import { useTodoBadgeStore } from '@/features/todos/store'

export function AppShell() {
  const location = useLocation()
  const authStatus = useAuthStore((state) => state.status)
  const refreshTodoBadge = useTodoBadgeStore((state) => state.refresh)
  const resetTodoBadge = useTodoBadgeStore((state) => state.reset)

  // 登录后按真实未完成待办计算红点；退出登录时清零。
  useEffect(() => {
    if (authStatus === 'authenticated') void refreshTodoBadge()
    else if (authStatus === 'anonymous') resetTodoBadge()
  }, [authStatus, refreshTodoBadge, resetTodoBadge])

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[206px_minmax(0,1fr)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[70] focus:rounded-md focus:bg-ink focus:px-3 focus:py-2 focus:text-sm focus:text-ink-inverse"
      >
        跳到主要内容
      </a>

      <Sidebar />

      <div className="flex min-h-dvh min-w-0 flex-col">
        <Topbar />
        <main
          id="main"
          tabIndex={-1}
          className="flex-1 px-5 pt-6 pb-24 focus:outline-none sm:px-8 lg:px-12 lg:pt-8 lg:pb-12"
        >
          {/* 路由切换时整体淡入，遵循 150–300ms 的轻量动效范围。 */}
          <div
            key={location.pathname}
            className="mx-auto flex w-full max-w-[1240px] animate-fade-in flex-col gap-7"
          >
            <Suspense
              fallback={
                <p role="status" className="text-sm text-ink-muted">
                  正在加载页面…
                </p>
              }
            >
              <Outlet />
            </Suspense>
          </div>
        </main>
      </div>

      <MobileNav />
    </div>
  )
}
