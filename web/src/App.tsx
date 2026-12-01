import { useEffect } from 'react'

import { ErrorBoundary } from '@/components/layout/ErrorBoundary'
import { ToastProvider } from '@/components/ui/Toast'
import { useAuthStore } from '@/features/auth/store'
import { useThemeStore } from '@/features/theme/store'
import { AppRoutes } from '@/router'
import { useVaultStore } from '@/store/useVaultStore'

export function App() {
  const initialize = useVaultStore((state) => state.initialize)
  const initializeAuth = useAuthStore((state) => state.initialize)
  const initializeTheme = useThemeStore((state) => state.initialize)

  useEffect(() => {
    void initialize()
    void initializeAuth()
    initializeTheme()
  }, [initialize, initializeAuth, initializeTheme])

  return (
    <ErrorBoundary>
      <ToastProvider>
        <AppRoutes />
      </ToastProvider>
    </ErrorBoundary>
  )
}
