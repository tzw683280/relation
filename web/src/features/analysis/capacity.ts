import { findLocalModel } from '@/constants/model-catalog'
import { providerIds, type ProviderId } from '@/constants/providers'
import { normalizeAnalysisText } from '@/features/analysis/analysis-text'
import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'

/**
 * 上下文容量判断与分段计划。
 *
 * 这里只做保守估算：不同供应商 tokenizer 不同，估算值仅用于判断能否一次放入上下文，
 * 不用于声称精确费用。无法可靠估算时界面必须明确说明，不能虚构金额。
 *
 * 容量按「模型 ID」逐个配置：不同模型的上下文与输出上限互不套用。
 * 已下线模型（如 deepseek-chat / deepseek-v3 系列）不再出现在任何规格里。
 */

export interface ContextCapacity {
  contextTokens: number
  /** 单次请求允许申请的最大输出 token；实际输出由模型按任务决定。 */
  maxOutputTokens: number
  /** known：来自供应商公开规格或已核对数据；conservative：未知模型使用保守值。 */
  source: 'known' | 'conservative'
}

const DEFAULT_CAPACITY: ContextCapacity = {
  contextTokens: 32_000,
  maxOutputTokens: 8_000,
  source: 'conservative',
}

/**
 * 当前保留模型的规格表（按精确 model ID 匹配）。
 *
 * 依据（核对时间 2026-11-25，均来自各供应商官方文档）：
 * - DeepSeek 模型 & 价格：deepseek-flash / deepseek-v4-pro 上下文 1M，最大输出 384K；
 * - Kimi 模型参数参考：K3 系列上下文 1M，`max_completion_tokens` 最大 1,048,576；
 *   K2.6 上下文 256K，K2.5 上下文 262,144；
 * - 智谱 GLM-5.3 / 5.2 上下文 1M、最大输出 128K；GLM-5.1 / 4.7 / 4.6 上下文 200K、最大输出 128K；
 * - 阿里云百炼：qwen4-max / qwen3.8-flash / qwen3.7-plus 上下文 1M，最大输出 131,072。
 *
 * maxOutputTokens 是官方允许的单次输出上限，不是强制输出长度；报告只申请所需预算，
 * 实际篇幅仍由证据量决定。
 */
const MODEL_SPECS: Readonly<Record<string, ContextCapacity>> = {
  // DeepSeek（思考模式默认开启，思考与正文共享 max_tokens）
  'deepseek-flash': { contextTokens: 1_000_000, maxOutputTokens: 384_000, source: 'known' },
  'deepseek-v4-pro': { contextTokens: 1_000_000, maxOutputTokens: 384_000, source: 'known' },
  // 智谱 GLM（5.x 始终思考；GLM-4.7-Flash 为官方免费档）
  'glm-5.3': { contextTokens: 1_000_000, maxOutputTokens: 128_000, source: 'known' },
  'glm-5.2': { contextTokens: 1_000_000, maxOutputTokens: 128_000, source: 'known' },
  'glm-5.1': { contextTokens: 200_000, maxOutputTokens: 128_000, source: 'known' },
  'glm-4.7': { contextTokens: 200_000, maxOutputTokens: 128_000, source: 'known' },
  'glm-4.7-flash': { contextTokens: 200_000, maxOutputTokens: 128_000, source: 'known' },
  'glm-4.6': { contextTokens: 200_000, maxOutputTokens: 128_000, source: 'known' },
  // Kimi：K3 系列 1M，K2.6 256K，K2.5 262,144
  'kimi-k3': { contextTokens: 1_000_000, maxOutputTokens: 1_048_576, source: 'known' },
  'kimi-k3.1-pro': { contextTokens: 1_000_000, maxOutputTokens: 1_048_576, source: 'known' },
  'kimi-k2.6': { contextTokens: 256_000, maxOutputTokens: 32_768, source: 'known' },
  'kimi-k2.5': { contextTokens: 262_144, maxOutputTokens: 32_768, source: 'known' },
  // 阿里云百炼
  'qwen4-max': { contextTokens: 1_000_000, maxOutputTokens: 131_072, source: 'known' },
  'qwen3.7-plus': { contextTokens: 1_000_000, maxOutputTokens: 131_072, source: 'known' },
  'qwen3.8-flash': { contextTokens: 1_000_000, maxOutputTokens: 131_072, source: 'known' },
}

/** 关系报告期望的输出预算；远低于多数模型上限，但足以生成完整报告。 */
const REPORT_OUTPUT_TOKENS = 64_000

/**
 * 本地模型清单里登记的上下文容量。
 * 用于规格表未列出的已发现模型；只有清单也没有的自定义模型才退回保守值。
 */
function catalogCapacity(model: string, providerId?: ProviderId): ContextCapacity | null {
  const modelId = model.trim()
  if (!modelId) return null
  const owners = providerId
    ? [providerId, ...providerIds.filter((id) => id !== providerId)]
    : providerIds
  for (const owner of owners) {
    const found = findLocalModel(owner, modelId)
    if (found?.contextWindow) {
      return {
        contextTokens: found.contextWindow,
        // 清单只登记上下文，输出按报告所需空间给一个中间值。
        maxOutputTokens: 16_000,
        source: 'known',
      }
    }
  }
  return null
}

export function contextCapacityFor(model: string, providerId?: ProviderId): ContextCapacity {
  const modelId = model.trim().toLowerCase()
  const spec = MODEL_SPECS[modelId]
  if (spec) return spec
  return catalogCapacity(model, providerId) ?? DEFAULT_CAPACITY
}

/** 单次请求允许申请的最大输出 token。 */
export function maxOutputTokensFor(model: string, providerId?: ProviderId): number {
  return contextCapacityFor(model, providerId).maxOutputTokens
}

/**
 * 报告阶段实际申请的输出预算。
 * 只申请生成一份完整报告所需的量，不按官方上限索要；截断时才会继续向上限扩大。
 */
export function reportOutputTokensFor(model: string, providerId?: ProviderId): number {
  return Math.min(contextCapacityFor(model, providerId).maxOutputTokens, REPORT_OUTPUT_TOKENS)
}

/**
 * 单次请求可以安全放入的输入 token 上限。
 * 预留 system 提示、报告输出预算与 tokenizer 误差，避免刚好卡在边界上。
 */
export function usableInputTokens(model: string, providerId?: ProviderId): number {
  const capacity = contextCapacityFor(model, providerId)
  const reserve = reportOutputTokensFor(model, providerId) + 2_500
  return Math.max(capacity.contextTokens - reserve, 2_000)
}

/** 估算一段文本的 token：中日韩字符按 1 token，其他字符按 3.5 字符 1 token。 */
export function estimateTextTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (char.charCodeAt(0) > 0x2e80) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk + other / 3.5)
}

const PER_MESSAGE_OVERHEAD = 10

/** 估算一组标准化消息的输入 token（按实际发送的标准化文本计算）。 */
export function estimateMessagesTokens(messages: AnalysisSourceMessage[]): number {
  let total = 0
  for (const message of messages) {
    total +=
      estimateTextTokens(normalizeAnalysisText(message)) +
      estimateTextTokens(message.sender) +
      PER_MESSAGE_OVERHEAD
  }
  return total
}

export interface MessageRange {
  from: number
  to: number
  tokens: number
}

export interface ReadingPlan {
  /** 完整记录能一次放入上下文时只有一个分段。 */
  singleShot: boolean
  ranges: MessageRange[]
  totalTokens: number
  budgetTokens: number
  capacity: ContextCapacity
}

/**
 * 按 token 预算把消息切成连续区间。
 * 不会为了压缩而丢弃消息；单个超长消息也会独占一段，由模型侧判断是否超限。
 */
export function planReading(
  messages: AnalysisSourceMessage[],
  model: string,
  options: { maxMessagesPerChunk?: number; providerId?: ProviderId } = {},
): ReadingPlan {
  const budgetTokens = usableInputTokens(model, options.providerId)
  const capacity = contextCapacityFor(model, options.providerId)
  const totalTokens = estimateMessagesTokens(messages)
  if (totalTokens <= budgetTokens) {
    return {
      singleShot: true,
      ranges: messages.length > 0 ? [{ from: 0, to: messages.length, tokens: totalTokens }] : [],
      totalTokens,
      budgetTokens,
      capacity,
    }
  }

  const maxMessages = options.maxMessagesPerChunk ?? 400
  const ranges: MessageRange[] = []
  let from = 0
  let used = 0
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] as AnalysisSourceMessage
    const cost =
      estimateTextTokens(message.text) +
      estimateTextTokens(message.sender) +
      PER_MESSAGE_OVERHEAD
    const count = index - from
    if (count > 0 && (used + cost > budgetTokens || count >= maxMessages)) {
      ranges.push({ from, to: index, tokens: used })
      from = index
      used = 0
    }
    used += cost
  }
  if (from < messages.length) ranges.push({ from, to: messages.length, tokens: used })
  return { singleShot: false, ranges, totalTokens, budgetTokens, capacity }
}
