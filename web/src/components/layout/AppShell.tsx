import { useEffect } from 'react'
import { Outlet } from 'react-router-dom'
import { Suspense } from 'react'

import { MobileNav } from '@/components/layout/MobileNav'
import { Sidebar } from '@/components/layout/Sidebar'
import { Topbar } from '@/components/layout/Topbar'
import { useAuthStore } from '@/features/auth/store'
import { loadCloudSettings, saveCloudSettings } from '@/features/settings/cloud'
import { useThemeStore, isThemePreference } from '@/features/theme/store'
import { useTodoBadgeStore } from '@/features/todos/store'

export function AppShell() {
  const authStatus = useAuthStore((state) => state.status)
  const refreshTodoBadge = useTodoBadgeStore((state) => state.refresh)
  const resetTodoBadge = useTodoBadgeStore((state) => state.reset)

  // 登录后按真实未完成待办计算红点；退出登录时清零。
  useEffect(() => {
    if (authStatus === 'authenticated') void refreshTodoBadge()
    else if (authStatus === 'anonymous') resetTodoBadge()
  }, [authStatus, refreshTodoBadge, resetTodoBadge])

  // 登录后读取云端非敏感设置（主题）；云端没有记录时把本机主题作为初始值上传。
  useEffect(() => {
    if (authStatus !== 'authenticated') return
    let cancelled = false
    void (async () => {
      const settings = await loadCloudSettings()
      if (cancelled || !settings) return
      const theme = settings.theme
      if (isThemePreference(theme)) {
        useThemeStore.getState().applyRemote(theme)
      } else {
        await saveCloudSettings({ theme: useThemeStore.getState().preference })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [authStatus])

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[264px_minmax(0,1fr)]">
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
          className="flex-1 px-4 pt-6 pb-24 focus:outline-none sm:px-6 lg:px-10 lg:pt-8 lg:pb-12"
        >
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-7">
            <Suspense fallback={<p role="status" className="text-sm text-ink-muted">正在加载页面…</p>}>
              <Outlet />
            </Suspense>
          </div>
        </main>
      </div>

      <MobileNav />
    </div>
  )
}
