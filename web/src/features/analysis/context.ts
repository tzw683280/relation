import { providers } from '@/constants/providers'
import type { ProviderConfig } from '@/features/provider-settings/storage'

/** 供供应商请求体使用的类型与展示名；分析流程统一在 engine.ts 中编排。 */

/** OpenAI 兼容的多模态分段；只有视觉模型请求会使用图片分段。 */
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface ChatRequestBody {
  model: string
  messages: Array<{
    role: 'system' | 'user' | 'assistant'
    content: string | ChatContentPart[]
  }>
  /**
   * 由统一请求封装按「供应商 + 模型」策略注入或移除；
   * 调用方不直接决定该参数，避免不同阶段使用不同温度。
   */
  temperature?: number
  /** 由统一请求封装按「供应商 + 模型」策略注入；仅官方支持的模型发送。 */
  reasoning_effort?: 'low' | 'high' | 'max'
  /** 由统一请求封装按「供应商 + 模型」策略注入；用于显式开启思考的模型。 */
  thinking?: { type: 'enabled' | 'disabled' }
  /** 百炼 OpenAI 兼容模式的思考开关与思考预算；仅官方支持的模型发送。 */
  enable_thinking?: boolean
  thinking_budget?: number
  max_tokens: number
  response_format?: { type: 'json_object' }
  stream: false
}

export function providerDisplayName(providerId: ProviderConfig['providerId']): string {
  return providers.find((provider) => provider.id === providerId)?.name ?? providerId
}
