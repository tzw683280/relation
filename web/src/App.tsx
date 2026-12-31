import { useEffect } from 'react'

import { ErrorBoundary } from '@/components/layout/ErrorBoundary'
import { ToastProvider } from '@/components/ui/Toast'
import { useAuthStore } from '@/features/auth/store'
import { AppRoutes } from '@/router'
import { useVaultStore } from '@/store/useVaultStore'

export function App() {
  const initialize = useVaultStore((state) => state.initialize)
  const initializeAuth = useAuthStore((state) => state.initialize)

  useEffect(() => {
    void initialize()
    void initializeAuth()
  }, [initialize, initializeAuth])

  useEffect(() => {
    const root = document.documentElement
    const sync = () => {
      if (document.visibilityState === 'hidden') root.dataset.pageHidden = 'true'
      else delete root.dataset.pageHidden
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      delete root.dataset.pageHidden
    }
  }, [])

  return (
    <ErrorBoundary>
      <ToastProvider>
        <AppRoutes />
      </ToastProvider>
    </ErrorBoundary>
  )
}
