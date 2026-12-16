import { looksLikeVisionModel } from '@/constants/model-catalog'
import { providerDisplayName } from '@/features/analysis/context'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import {
  listProviderConfigSummaries,
  loadProviderConfig,
  type ProviderId,
} from '@/features/provider-settings/storage'

/**
 * 视觉模型独立于关系分析模型：
 * 只从用户已保存的供应商模型中挑选名称符合视觉能力的模型，
 * 不自动替换用户的关系分析模型，也不猜测未配置的模型。
 */
export interface VisionModelOption {
  key: string
  providerId: ProviderId
  providerName: string
  model: string
}

export async function listVisionModelOptions(): Promise<VisionModelOption[]> {
  const summaries = await listProviderConfigSummaries()
  const options: VisionModelOption[] = []
  for (const [providerId, summary] of Object.entries(summaries)) {
    if (!summary) continue
    const models = summary.models.length > 0 ? summary.models : [summary.model]
    for (const model of models) {
      if (!model || !looksLikeVisionModel(model)) continue
      options.push({
        key: `${providerId}::${model}`,
        providerId: providerId as ProviderId,
        providerName: providerDisplayName(providerId as ProviderId),
        model,
      })
    }
  }
  return options
}

export async function resolveVisionProvider(
  option: VisionModelOption | null,
): Promise<ResolvedAnalysisProvider | null> {
  if (!option) return null
  const config = await loadProviderConfig(option.providerId)
  if (!config || !config.models?.includes(option.model)) return null
  return { config, providerName: option.providerName, model: option.model }
}
