import { create } from 'zustand'

import { AppError, errorCodes } from '@/lib/errors'
import type { FeatureId } from '@/constants/providers'
import {
  testProviderConnection,
  type ConnectionResult,
} from '@/features/provider-settings/connection'
import {
  deleteProviderConfig,
  loadFeatureSelections,
  loadProviderConfig,
  readProviderConfigs,
  saveProviderConfig,
  setFeatureDefault as persistFeatureDefault,
  type FeatureSelection,
  type ProviderConfig,
  type ProviderConfigInput,
  type ProviderConfigSummary,
  type ProviderId,
} from '@/features/provider-settings/storage'

interface ProviderSettingsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  configs: Partial<Record<ProviderId, ProviderConfigSummary>>
  /** 本地记录存在但凭据/解密失败，不能当成“未配置”。 */
  unreadable: ProviderId[]
  /** 凭据中仍有 Key，但当前 origin 下没有本地配置（多为开发地址变化）。 */
  orphaned: ProviderId[]
  featureDefaults: Partial<Record<FeatureId, FeatureSelection>>
  load: () => Promise<void>
  read: (providerId: ProviderId) => Promise<ProviderConfig | null>
  save: (input: ProviderConfigInput) => Promise<ProviderConfigSummary>
  remove: (providerId: ProviderId) => Promise<void>
  setFeatureDefault: (feature: FeatureId, selection: FeatureSelection) => Promise<void>
  test: (providerId: ProviderId) => Promise<ConnectionResult>
  /** 清空全部本地数据后丢弃内存中的配置摘要。 */
  reset: () => void
}

/**
 * 供应商配置的全局状态只保存摘要（不含 Key）。
 * 明文 Key 仅在保存、读取与测试时短暂出现在内存中。
 */

/** 记录保存/删除的先后顺序，避免启动时的读取结果覆盖刚完成的写入。 */
let mutationSeq = 0

export const useProviderSettings = create<ProviderSettingsState>((set, get) => ({
  status: 'idle',
  configs: {},
  unreadable: [],
  orphaned: [],
  featureDefaults: {},

  load: async () => {
    const seq = mutationSeq
    set({ status: 'loading' })
    try {
      const { summaries, unreadable, orphaned } = await readProviderConfigs()
      const featureDefaults = await loadFeatureSelections()
      // 读取期间用户保存或删除了配置：丢弃这次旧结果，避免把新状态覆盖掉。
      if (seq !== mutationSeq) {
        set({ status: 'ready' })
        return
      }
      set({ configs: summaries, unreadable, orphaned, featureDefaults, status: 'ready' })
    } catch (error) {
      set({ status: 'error' })
      throw error
    }
  },

  read: (providerId) => loadProviderConfig(providerId),

  save: async (input) => {
    mutationSeq += 1
    const summary = await saveProviderConfig(input)
    const featureDefaults = await loadFeatureSelections()
    set((state) => ({
      configs: { ...state.configs, [summary.providerId]: summary },
      unreadable: state.unreadable.filter((id) => id !== summary.providerId),
      orphaned: state.orphaned.filter((id) => id !== summary.providerId),
      featureDefaults,
    }))
    return summary
  },

  remove: async (providerId) => {
    mutationSeq += 1
    await deleteProviderConfig(providerId)
    const featureDefaults = await loadFeatureSelections()
    set((state) => {
      const configs = { ...state.configs }
      delete configs[providerId]
      return {
        configs,
        unreadable: state.unreadable.filter((id) => id !== providerId),
        orphaned: state.orphaned.filter((id) => id !== providerId),
        featureDefaults,
      }
    })
  },

  setFeatureDefault: async (feature, selection) => {
    mutationSeq += 1
    const summary = await persistFeatureDefault(feature, selection)
    const featureDefaults = await loadFeatureSelections()
    set((state) => ({
      configs: { ...state.configs, [summary.providerId]: summary },
      featureDefaults,
    }))
  },

  test: async (providerId) => {
    const config = await get().read(providerId)
    if (!config) {
      throw new AppError({
        code: errorCodes.providerUnavailable,
        message: '该供应商尚未配置 API Key',
      })
    }
    return testProviderConnection(config)
  },

  reset: () => {
    set({ status: 'idle', configs: {}, unreadable: [], orphaned: [], featureDefaults: {} })
  },
}))
