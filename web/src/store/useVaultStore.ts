import { create } from 'zustand'

import { AppError, errorCodes, toAppError } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'
import { openDatabase } from '@/lib/db'
import { runDataMigrations } from '@/lib/db/migrations'
import { ensureVault, getVaultSummary, type VaultSummary } from '@/lib/vault/vault'

/** 本地存储就绪状态：不再有「密码解锁」环节。 */
export type VaultStatus = 'loading' | 'ready' | 'error'

interface VaultState {
  status: VaultStatus
  summary: VaultSummary | null
  errorMessage: string | null
  initialize: () => Promise<void>
  reinitialize: () => Promise<void>
  refreshSummary: () => Promise<void>
}

/**
 * 本地存储状态机（设备密钥版）。
 * - 启动时自动创建/装载设备密钥，无需用户输入密码；
 * - 失败时明确报错，不阻塞其它页面渲染。
 */
export const useVaultStore = create<VaultState>((set, get) => ({
  status: 'loading',
  summary: null,
  errorMessage: null,

  initialize: async () => {
    if (get().status === 'ready') return
    set({ status: 'loading', errorMessage: null })
    try {
      await openDatabase()
      const summary = await ensureVault()
      await runDataMigrations()
      set({ status: 'ready', summary, errorMessage: null })
      logger.info('local_storage_ready')
    } catch (error) {
      const appError = toAppError(error)
      set({
        status: 'error',
        summary: null,
        errorMessage: appError.message,
      })
      logger.warn('local_storage_init_failed', { code: appError.code })
    }
  },

  /** 清空本地数据后重新生成设备密钥。 */
  reinitialize: async () => {
    set({ status: 'loading', summary: null, errorMessage: null })
    await get().initialize()
  },

  refreshSummary: async () => {
    if (get().status !== 'ready') return
    try {
      set({ summary: await getVaultSummary() })
    } catch {
      // 摘要刷新失败不影响已就绪的数据访问。
    }
  },
}))

/** 供非 React 场景读取当前是否就绪。 */
export function isLocalStorageReady(): boolean {
  return useVaultStore.getState().status === 'ready'
}

export function requireLocalStorage(): void {
  if (!isLocalStorageReady()) {
    throw new AppError({
      code: errorCodes.vaultNotReady,
      message: '本地存储尚未就绪',
    })
  }
}
