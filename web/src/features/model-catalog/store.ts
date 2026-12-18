import { create } from 'zustand'

import { providerIds, type ProviderId } from '@/constants/providers'
import {
  localModels,
  mergeConfiguredModels,
  mergeDiscoveredModels,
  type ModelMeta,
} from '@/constants/model-catalog'
import { fetchProviderModels } from '@/features/provider-settings/connection'
import { loadProviderConfig } from '@/features/provider-settings/storage'

export interface ProviderCatalog {
  /** local：内置清单；loading：读取官方列表；synced：已合并官方列表；failed：读取失败但保留内置清单。 */
  status: 'local' | 'loading' | 'synced' | 'failed'
  models: ModelMeta[]
  /** 官方列表读取失败时显示原因；不影响内置模型可用。 */
  message?: string
  fetchedAt?: string
}

interface ModelCatalogState {
  byProvider: Partial<Record<ProviderId, ProviderCatalog>>
  /** 加载本地清单（不触网）。 */
  ensureLocal: (providerId: ProviderId) => void
  /** 使用已保存的 Key 读取官方模型列表；失败保留本地清单。 */
  refresh: (providerId: ProviderId) => Promise<void>
  /** 把用户自定义模型 ID 合并到本地清单。 */
  registerConfigured: (providerId: ProviderId, modelIds: readonly string[]) => void
  reset: () => void
}

function localState(providerId: ProviderId, modelIds?: readonly string[]): ProviderCatalog {
  const models = modelIds
    ? mergeConfiguredModels(providerId, localModels(providerId), modelIds)
    : localModels(providerId)
  return { status: 'local', models }
}

export const useModelCatalog = create<ModelCatalogState>((set, get) => ({
  byProvider: {},

  ensureLocal: (providerId) => {
    if (get().byProvider[providerId]) return
    set((state) => ({
      byProvider: { ...state.byProvider, [providerId]: localState(providerId) },
    }))
  },

  refresh: async (providerId) => {
    set((state) => ({
      byProvider: {
        ...state.byProvider,
        [providerId]: {
          ...(state.byProvider[providerId] ?? localState(providerId)),
          status: 'loading',
        },
      },
    }))

    let configuredIds: readonly string[] = []
    try {
      const config = await loadProviderConfig(providerId)
      if (!config) {
        set((state) => ({
          byProvider: {
            ...state.byProvider,
            [providerId]: {
              ...localState(providerId),
              status: 'failed',
              message: '尚未配置 API Key，无法读取官方模型列表。',
            },
          },
        }))
        return
      }
      configuredIds = config.models ?? []

      const result = await fetchProviderModels(config)
      if (result.ok) {
        const fetchedAt = new Date().toISOString()
        const models = mergeConfiguredModels(
          providerId,
          mergeDiscoveredModels(providerId, result.modelIds),
          configuredIds,
        )
        set((state) => ({
          byProvider: {
            ...state.byProvider,
            [providerId]: { status: 'synced', models, fetchedAt },
          },
        }))
        return
      }

      const unsupported = result.kind === 'unsupported'
      set((state) => ({
        byProvider: {
          ...state.byProvider,
          [providerId]: {
            ...localState(providerId, configuredIds),
            status: unsupported ? 'local' : 'failed',
            message: unsupported
              ? '该供应商未开放模型列表接口，使用已确认的内置清单。'
              : result.message,
          },
        },
      }))
    } catch {
      set((state) => ({
        byProvider: {
          ...state.byProvider,
          [providerId]: {
            ...localState(providerId, configuredIds),
            status: 'failed',
            message: '读取模型列表失败，继续使用已确认的内置清单。',
          },
        },
      }))
    }
  },

  registerConfigured: (providerId, modelIds) => {
    set((state) => {
      const current = state.byProvider[providerId] ?? localState(providerId)
      return {
        byProvider: {
          ...state.byProvider,
          [providerId]: {
            ...current,
            models: mergeConfiguredModels(providerId, current.models, modelIds),
          },
        },
      }
    })
  },

  reset: () => {
    set({ byProvider: {} })
  },
}))

/** 未初始化时回退到本地清单，避免界面空白。 */
export function catalogFor(
  byProvider: Partial<Record<ProviderId, ProviderCatalog>>,
  providerId: ProviderId,
): ProviderCatalog {
  return byProvider[providerId] ?? localState(providerId)
}

export function allProviderIds(): readonly ProviderId[] {
  return providerIds
}
