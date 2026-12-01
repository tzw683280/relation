import type { ProviderId } from '@/constants/providers'

/**
 * 供应商官方已下线 / 已弃用的模型。
 *
 * 依据（核对时间 2026-11-25）：
 * - DeepSeek 官方更新日志：deepseek-chat、deepseek-reasoner 于 2026-07-24 弃用，
 *   由 deepseek-flash（V4.1 Flash）与 deepseek-v4-pro 取代。
 * - Kimi 官方模型列表：moonshot-v1 系列与 kimi-latest 已下线。
 *
 * 只按「供应商 + 精确模型 ID」判断，不做名称模糊匹配，避免误伤其它供应商的同名模型。
 * 历史报告中的模型名称不受影响，这里只阻止旧模型进入新任务。
 */
const DEPRECATED_MODEL_IDS: Partial<Record<ProviderId, readonly string[]>> = {
  // DeepSeek 直连与百炼渠道的 V3 系列均已由 V4 系列取代，不再作为可选项。
  deepseek: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3', 'deepseek-v3.1', 'deepseek-v3.2'],
  bailian: ['deepseek-v3', 'deepseek-v3.1', 'deepseek-v3.2'],
  kimi: [
    'moonshot-v1-8k',
    'moonshot-v1-32k',
    'moonshot-v1-128k',
    'moonshot-v1-auto',
    'kimi-latest',
  ],
}

export function isDeprecatedModel(providerId: ProviderId, modelId: string): boolean {
  const id = modelId.trim().toLowerCase()
  if (!id) return false
  return (DEPRECATED_MODEL_IDS[providerId] ?? []).includes(id)
}

/** 过滤已下线模型并去重，保留原始顺序与大小写。 */
export function filterSupportedModels(
  providerId: ProviderId,
  modelIds: readonly string[],
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of modelIds) {
    const id = raw.trim()
    if (!id || seen.has(id) || isDeprecatedModel(providerId, id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}
