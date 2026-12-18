import { useEffect, useMemo, useState } from 'react'

import { providerIds, type FeatureId, type ProviderId } from '@/constants/providers'
import { findLocalModel } from '@/constants/model-catalog'
import { isDeprecatedModel } from '@/constants/deprecated-models'
import { providerDisplayName } from '@/features/analysis/context'
import {
  loadProviderConfig,
  listProviderConfigSummaries,
  type ProviderConfigSummary,
} from '@/features/provider-settings/storage'
import { resolveFeatureProvider, type ResolvedAnalysisProvider } from '@/features/analysis/provider'

export interface ModelOption {
  key: string
  providerId: ProviderId
  providerName: string
  model: string
  /** 官方当前政策为免费调用；未知模型为 false。 */
  isFree: boolean
}

export interface ModelSelection {
  providerId: ProviderId
  model: string
}

/** 读取本机已保存的供应商与模型；没有任何配置时返回空列表。 */
export function useModelOptions(feature: FeatureId = 'analysis') {
  const [summaries, setSummaries] = useState<Partial<Record<ProviderId, ProviderConfigSummary>>>({})
  const [selection, setSelection] = useState<ModelSelection | null>(null)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let active = true
    Promise.all([listProviderConfigSummaries(), resolveFeatureProvider(feature)])
      .then(([summaryList, resolved]) => {
        if (!active) return
        setSummaries(summaryList)
        if (resolved) {
          setSelection(
            (previous) =>
              previous ?? { providerId: resolved.config.providerId, model: resolved.model },
          )
        }
        setLoaded(true)
      })
      .catch(() => {
        if (active) setLoaded(true)
      })
    return () => {
      active = false
    }
  }, [feature])

  const options = useMemo<ModelOption[]>(() => {
    const list: ModelOption[] = []
    for (const providerId of providerIds) {
      const summary = summaries[providerId]
      if (!summary) continue
      // 已下线模型即使残留在本地配置里，也不进入可选列表。
      const models = (summary.models.length > 0 ? summary.models : [summary.model]).filter(
        (model) => model && !isDeprecatedModel(providerId, model),
      )
      for (const model of models) {
        list.push({
          key: `${providerId}::${model}`,
          providerId,
          providerName: providerDisplayName(providerId),
          model,
          isFree: findLocalModel(providerId, model)?.isFree === true,
        })
      }
    }
    if (selection && !isDeprecatedModel(selection.providerId, selection.model)) {
      const key = `${selection.providerId}::${selection.model}`
      if (!list.some((option) => option.key === key)) {
        list.unshift({
          key,
          providerId: selection.providerId,
          providerName: providerDisplayName(selection.providerId),
          model: selection.model,
          isFree: findLocalModel(selection.providerId, selection.model)?.isFree === true,
        })
      }
    }
    return list
  }, [summaries, selection])

  return { options, selection, setSelection, loaded }
}

/** 按所选模型读取 API Key；Key 只在本机凭据管理器中。 */
export async function resolveSelection(
  selection: ModelSelection | null,
): Promise<ResolvedAnalysisProvider | null> {
  if (!selection) return null
  if (isDeprecatedModel(selection.providerId, selection.model)) return null
  const config = await loadProviderConfig(selection.providerId)
  if (!config) return null
  // 只允许使用该供应商当前保存的受支持模型，避免界面与请求使用不同模型。
  if (!config.models || !config.models.includes(selection.model)) return null
  return { config, providerName: providerDisplayName(selection.providerId), model: selection.model }
}
