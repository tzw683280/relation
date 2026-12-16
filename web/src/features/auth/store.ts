import { create } from 'zustand'

import { apiRequest, isUnauthorized } from '@/lib/api-client'
import { AppError, errorCodes } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'

export interface AuthUser {
  id: string
  email: string
  username: string
  createdAt: string
  emailVerifiedAt?: string | null
}

const TOKEN_KEY = 'relation.auth.token'

// The local development process supplies a new token on restart. Keep it out of persistent storage.
const devToken = import.meta.env.DEV ? import.meta.env.VITE_DEV_LOCAL_TOKEN?.trim() : undefined

export function readStoredToken(): string | null {
  if (devToken) return devToken
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

function writeStoredToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {
    // 隐私模式下不可用：仅影响刷新后保持登录，不影响当前会话。
  }
}

export type AuthStatus = 'idle' | 'loading' | 'anonymous' | 'authenticated'

interface AuthState {
  status: AuthStatus
  user: AuthUser | null
  token: string | null
  initialize: () => Promise<void>
}

export const useAuthStore = create<AuthState>((set, get) => ({
  status: 'idle',
  user: null,
  token: null,

  initialize: async () => {
    if (get().status !== 'idle') return
    const token = readStoredToken()
    if (!token) {
      set({ status: 'anonymous', token: null, user: null })
      return
    }
    set({ status: 'loading' })
    try {
      const data = await apiRequest<{ user: AuthUser }>('/api/v1/auth/me', { token })
      set({ status: 'authenticated', token, user: data.user })
      logger.info('auth_restored')
    } catch (error) {
      // 会话过期或后端不可达：清空失效令牌，等待下次启动重新获取。
      if (!devToken && isUnauthorized(error)) writeStoredToken(null)
      set({ status: 'anonymous', token: null, user: null })
      logger.warn('auth_restore_failed')
    }
  },
}))

/** 供非 React 场景（feature service）取当前令牌。 */
export function currentToken(): string | null {
  return useAuthStore.getState().token ?? readStoredToken()
}

export function requireToken(): string {
  const token = currentToken()
  if (!token) {
    throw new AppError({ code: errorCodes.authRequired })
  }
  return token
}
