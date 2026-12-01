/**
 * 模型供应商配置。
 * 能力字段一律标注「待实测」：真实结论只能来自实际请求，
 * 不允许在 UI 上宣称未经测试的能力。
 */
export type CapabilityState = 'untested' | 'supported' | 'unsupported'

export const capabilityLabel: Record<CapabilityState, string> = {
  untested: '待实测',
  supported: '已支持',
  unsupported: '不支持',
}

export type ProviderId = 'deepseek' | 'zhipu' | 'kimi' | 'bailian'

export const providerIds: readonly ProviderId[] = ['deepseek', 'zhipu', 'kimi', 'bailian']

export interface ProviderInfo {
  readonly id: ProviderId
  readonly name: string
  readonly vendor: string
  readonly baseUrl: string
  /** 是否提供 GET /models 模型列表接口（以实测为准）。 */
  readonly supportsModelDiscovery: boolean
  readonly structuredOutput: CapabilityState
  readonly streaming: CapabilityState
  readonly cancelable: CapabilityState
  readonly corsDirect: CapabilityState
  readonly notes: string
}

export const providers: readonly ProviderInfo[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: '深度求索',
    baseUrl: 'https://api.deepseek.com',
    supportsModelDiscovery: true,
    structuredOutput: 'supported',
    streaming: 'untested',
    cancelable: 'untested',
    corsDirect: 'untested',
    notes: '已用于关系分析真实调用。',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    vendor: '智谱 AI',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    supportsModelDiscovery: false,
    structuredOutput: 'untested',
    streaming: 'untested',
    cancelable: 'untested',
    corsDirect: 'untested',
    notes: '中文表达稳定，适合顾问与人物画像类任务。',
  },
  {
    id: 'kimi',
    name: 'Kimi',
    vendor: '月之暗面',
    baseUrl: 'https://api.moonshot.cn/v1',
    supportsModelDiscovery: true,
    structuredOutput: 'untested',
    streaming: 'untested',
    cancelable: 'untested',
    corsDirect: 'untested',
    notes: '长上下文场景候选，可用模型以账号权限为准。',
  },
  {
    id: 'bailian',
    name: '阿里云百炼',
    vendor: '阿里云',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    supportsModelDiscovery: false,
    structuredOutput: 'untested',
    streaming: 'untested',
    cancelable: 'untested',
    corsDirect: 'untested',
    notes: '兼容 OpenAI 风格接口；模型 ID 与计费以百炼控制台为准。',
  },
]

export function providerInfo(providerId: ProviderId): ProviderInfo {
  const found = providers.find((provider) => provider.id === providerId)
  if (!found) throw new Error(`未知的模型供应商：${providerId}`)
  return found
}

export function providerName(providerId: ProviderId): string {
  return providerInfo(providerId).name
}

/** 允许为不同功能分别指定默认模型。 */
export const featureIds = ['analysis', 'advisor'] as const
export type FeatureId = (typeof featureIds)[number]

export const featureLabels: Record<FeatureId, string> = {
  analysis: '关系分析',
  advisor: '沟通顾问',
}

export const featureDescriptions: Record<FeatureId, string> = {
  analysis: '需要稳定结构化输出',
  advisor: '需要多轮对话',
}

export interface FeatureRoute {
  readonly id: FeatureId
  readonly label: string
  readonly description: string
}

export const featureRoutes: readonly FeatureRoute[] = featureIds.map((id) => ({
  id,
  label: featureLabels[id],
  description: featureDescriptions[id],
}))
