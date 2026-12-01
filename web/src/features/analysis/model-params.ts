import type { ProviderId } from '@/constants/providers'
import { contextCapacityFor } from '@/features/analysis/capacity'

/** 输入安全余量：system 提示、格式说明与 tokenizer 误差。 */
const INPUT_SAFETY_TOKENS = 1_500

/**
 * 采样参数（temperature）兼容规则。
 *
 * 背景：关系分析最初对所有模型统一发送 temperature=0.2，
 * 但 Kimi K3 系列只接受 1.0，请求会直接返回 HTTP 400
 * （invalid temperature: only 1 is allowed for this model）。
 *
 * 约束：
 * - 只有官方文档明确说明的模型才进入规则表，不按模型名称猜测；
 * - 按「供应商 + 模型 ID」精确匹配，不影响其它供应商的同名模型；
 * - 未收录的模型保持原有行为，避免为了修一个模型改坏其它模型。
 */

/** 可变温度模型使用的分析温度；必须在供应商允许范围内。 */
export const PREFERRED_TEMPERATURE = 0.2

export type TemperaturePolicy =
  | { kind: 'fixed'; value: number; reason: string }
  | { kind: 'provider_choose'; reason: string }
  | { kind: 'variable'; reason: string }

interface TemperatureRule {
  providerId: ProviderId
  modelIds: readonly string[]
  policy: TemperaturePolicy
}

/**
 * 依据（核对时间 2026-11-25）：
 * - Kimi 模型参数参考：K3 系列 temperature 固定 1.0；kimi-k2.7-code 固定 1.0；
 *   kimi-k2.6 思考模式固定 1.0、非思考模式固定 0.6。
 * - Kimi 思考模型使用说明：kimi-k2.5 / kimi-k2.6 固定使用 temperature=1.0。
 * - 真实请求返回：kimi-k3 HTTP 400 invalid temperature: only 1 is allowed for this model。
 * - DeepSeek 思考模式：不支持 temperature（传入不生效），因此不发送。
 * - 智谱 GLM-5.x / 4.7 官方推荐 temperature=1.0（配合思考模式）。
 */
const TEMPERATURE_RULES: readonly TemperatureRule[] = [
  {
    providerId: 'kimi',
    modelIds: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k2.7-code'],
    policy: {
      kind: 'fixed',
      value: 1,
      reason: 'Kimi 官方：K3 系列与 kimi-k2.7-code 的 temperature 固定为 1.0',
    },
  },
  {
    providerId: 'kimi',
    modelIds: ['kimi-k2.6', 'kimi-k2.5'],
    policy: {
      kind: 'provider_choose',
      reason:
        'Kimi 官方：K2.6 / K2.5 按思考模式固定温度（1.0 或 0.6），其它值会报错，因此不发送该参数',
    },
  },
  {
    providerId: 'deepseek',
    modelIds: ['deepseek-flash', 'deepseek-v4-pro'],
    policy: {
      kind: 'provider_choose',
      reason: 'DeepSeek 官方：思考模式下不支持 temperature（传入不生效），因此不发送',
    },
  },
  {
    providerId: 'zhipu',
    modelIds: ['glm-5.3', 'glm-5.2', 'glm-5.1', 'glm-4.7', 'glm-4.7-flash'],
    policy: {
      kind: 'fixed',
      value: 1,
      reason: '智谱官方：GLM-5.x / GLM-4.7 / GLM-4.7-Flash 思考模式推荐 temperature=1.0',
    },
  },
]

export function temperaturePolicyFor(providerId: ProviderId, model: string): TemperaturePolicy {
  const modelId = model.trim().toLowerCase()
  const rule = TEMPERATURE_RULES.find(
    (item) => item.providerId === providerId && item.modelIds.includes(modelId),
  )
  return (
    rule?.policy ?? {
      kind: 'variable',
      reason: '该供应商与模型没有已知的固定温度限制，使用分析默认温度',
    }
  )
}

/** 请求体里需要携带的采样参数；返回空对象表示不发送 temperature。 */
export function temperatureParamFor(
  providerId: ProviderId,
  model: string,
): { temperature?: number } {
  const policy = temperaturePolicyFor(providerId, model)
  if (policy.kind === 'fixed') return { temperature: policy.value }
  if (policy.kind === 'variable') return { temperature: PREFERRED_TEMPERATURE }
  return {}
}

/**
 * 在统一请求封装里应用温度策略：
 * fixed → 官方规定值；variable → 调用方给定值或默认值；provider_choose → 移除该字段。
 * 首次分析、重复分析、阅读与报告阶段都经过这里，不存在第二套参数逻辑。
 */
export function applyTemperaturePolicy<T extends { model: string; temperature?: number }>(
  body: T,
  providerId: ProviderId,
): T {
  const policy = temperaturePolicyFor(providerId, body.model)
  const next: T = { ...body }
  if (policy.kind === 'fixed') {
    next.temperature = policy.value
    return next
  }
  if (policy.kind === 'variable') {
    if (typeof next.temperature !== 'number') next.temperature = PREFERRED_TEMPERATURE
    return next
  }
  delete next.temperature
  return next
}

/**
 * 思考强度与输出预算规则。
 *
 * 三个用户档位：低 / 中 / 高，默认中档。供应商并不共享同一套参数：
 * - DeepSeek：思考模式默认开启，顶层 `reasoning_effort` 支持 low / high / max，思考与正文共享输出预算。
 * - Kimi K3 系列：始终开启思考，顶层 `reasoning_effort` 支持 low / high / max，思考与正文共享输出预算。
 * - 智谱 GLM-5.x：始终开启思考，`reasoning_effort` 支持 low / high / max；
 *   GLM-4.7-Flash 只确认支持 `thinking: {type:"enabled"}`，未确认 effort 取值，因此不发送 effort。
 * - 阿里云百炼（OpenAI 兼容模式）：支持 `enable_thinking` 与 `thinking_budget`。
 *   该字段未用真实 Key 验证；requestChatCompletion 在供应商明确拒绝时自动去掉思考参数重试一次。
 *
 * 官方 effort 只有 low / high / max 三档，因此用户的中档映射到官方 high：
 * 既不使用默认 max 造成过度推演，也不压到 low 导致分析肤浅。
 * 未确认支持的模型不发送任何思考参数，避免 HTTP 400，也不伪造能力。
 */
export type ReasoningEffort = 'low' | 'high' | 'max'

export type ThinkingLevel = 'low' | 'medium' | 'high'

export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'medium'

export const thinkingLevelLabels: Record<ThinkingLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
}

/** 面向普通用户的简短说明，不展示 technical token 参数。 */
export const thinkingLevelDescriptions: Record<ThinkingLevel, string> = {
  low: '减少额外推理，响应更快',
  medium: '平衡质量与速度，推荐',
  high: '适合复杂问题，可能消耗更多 Token',
}

export const thinkingLevels: readonly ThinkingLevel[] = ['low', 'medium', 'high']

/** 模型对思考强度的可控方式。 */
export type ThinkingSupport = 'effort' | 'budget' | 'switch' | 'none'

const EFFORT_BY_LEVEL: Record<ThinkingLevel, ReasoningEffort> = {
  low: 'low',
  medium: 'high',
  high: 'max',
}

/**
 * 各档位为思考预留的 token 空间。
 * 对「思考与正文共享输出预算」的模型，输出预算会把这份预留叠加到正文预算上。
 */
const THINKING_TOKENS_BY_LEVEL: Record<ThinkingLevel, number> = {
  low: 4_000,
  medium: 16_000,
  high: 32_000,
}

/** 思考模型的最低输出预算（中档），保留给旧调用方。 */
export const THINKING_MIN_OUTPUT_TOKENS = THINKING_TOKENS_BY_LEVEL.medium

interface ThinkingRule {
  providerId: ProviderId
  modelIds: readonly string[]
  support: Exclude<ThinkingSupport, 'none'>
}

const THINKING_RULES: readonly ThinkingRule[] = [
  {
    providerId: 'deepseek',
    modelIds: ['deepseek-flash', 'deepseek-v4-pro'],
    support: 'effort',
  },
  {
    providerId: 'kimi',
    modelIds: ['kimi-k3', 'kimi-k3.1-pro'],
    support: 'effort',
  },
  {
    providerId: 'zhipu',
    modelIds: ['glm-5.3', 'glm-5.2'],
    support: 'effort',
  },
  {
    providerId: 'zhipu',
    modelIds: ['glm-4.7-flash'],
    support: 'switch',
  },
  {
    providerId: 'bailian',
    modelIds: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash'],
    support: 'budget',
  },
]

/**
 * 始终开启思考（或显式开启后思考）且思考 token 占用输出预算的模型。
 * 这些模型的输出预算必须同时容纳思考与正文；与「是否支持 effort」无关。
 */
const SHARED_OUTPUT_THINKING_MODELS: ReadonlyArray<{
  providerId: ProviderId
  modelIds: readonly string[]
}> = [
  { providerId: 'kimi', modelIds: ['kimi-k3', 'kimi-k3.1-pro'] },
  { providerId: 'kimi', modelIds: ['kimi-k2.7-code', 'kimi-k2.6', 'kimi-k2.5'] },
  { providerId: 'deepseek', modelIds: ['deepseek-flash', 'deepseek-v4-pro'] },
  {
    providerId: 'zhipu',
    modelIds: ['glm-5.3', 'glm-5.2', 'glm-5.1', 'glm-4.7', 'glm-4.7-flash', 'glm-4.6'],
  },
  {
    providerId: 'bailian',
    modelIds: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash'],
  },
]

export type ThinkingSwitch = { type: 'enabled' | 'disabled' }
export type ThinkingParam = { type: 'enabled' }

export function thinkingSupportFor(providerId: ProviderId, model: string): ThinkingSupport {
  const modelId = model.trim().toLowerCase()
  const rule = THINKING_RULES.find(
    (item) => item.providerId === providerId && item.modelIds.includes(modelId),
  )
  return rule?.support ?? 'none'
}

/** GLM-4.7-Flash 按官方示例显式开启思考；其它模型未确认时保持不发送。 */
export function thinkingParamFor(
  providerId: ProviderId,
  model: string,
): ThinkingParam | null {
  return thinkingSupportFor(providerId, model) === 'switch' ? { type: 'enabled' } : null
}

/**
 * 在统一请求封装里注入思考开关（不含 effort）：
 * - switch → thinking.enabled
 * - budget → enable_thinking + thinking_budget
 * - 其它 → 不发送思考开关
 */
export function applyThinkingPolicy<
  T extends {
    model: string
    thinking?: ThinkingSwitch
    enable_thinking?: boolean
    thinking_budget?: number
  },
>(
  body: T,
  providerId: ProviderId,
  level: ThinkingLevel = DEFAULT_THINKING_LEVEL,
): T {
  const next: T = { ...body }
  delete next.thinking
  delete next.enable_thinking
  delete next.thinking_budget
  const support = thinkingSupportFor(providerId, body.model)
  if (support === 'switch') {
    next.thinking = { type: 'enabled' }
  } else if (support === 'budget') {
    next.enable_thinking = true
    next.thinking_budget = THINKING_TOKENS_BY_LEVEL[level]
  }
  return next
}

export function reasoningEffortFor(
  providerId: ProviderId,
  model: string,
  level: ThinkingLevel = DEFAULT_THINKING_LEVEL,
): ReasoningEffort | null {
  return thinkingSupportFor(providerId, model) === 'effort' ? EFFORT_BY_LEVEL[level] : null
}

/** 当前档位的思考预算；不支持预算控制的模型返回 null（不发送）。 */
export function thinkingBudgetFor(
  providerId: ProviderId,
  model: string,
  level: ThinkingLevel = DEFAULT_THINKING_LEVEL,
): number | null {
  return thinkingSupportFor(providerId, model) === 'budget'
    ? THINKING_TOKENS_BY_LEVEL[level]
    : null
}

/** 思考模型的最低输出预算；非思考模型返回 0。 */
export function thinkingOutputFloor(
  providerId: ProviderId,
  model: string,
  level: ThinkingLevel = DEFAULT_THINKING_LEVEL,
): number {
  return thinkingReserveFor(providerId, model, level)
}

/** 思考与正文共享输出预算的模型，按档位需要预留的思考空间；其它模型为 0。 */
export function thinkingReserveFor(
  providerId: ProviderId,
  model: string,
  level: ThinkingLevel = DEFAULT_THINKING_LEVEL,
): number {
  const modelId = model.trim().toLowerCase()
  const matched = SHARED_OUTPUT_THINKING_MODELS.some(
    (item) => item.providerId === providerId && item.modelIds.includes(modelId),
  )
  return matched ? THINKING_TOKENS_BY_LEVEL[level] : 0
}

/**
 * 实际发送的输出预算。
 *
 * 思考 token 与正文共享同一个输出预算，所以预算 = 正文所需 + 当前档位思考预留，
 * 再受模型官方输出上限与剩余上下文约束。这样不会只设一个很大的 max_tokens
 * 却让思考把最终报告挤掉，也不会为了思考无限放大预算。
 */
export function outputBudgetFor(
  providerId: ProviderId,
  model: string,
  desiredTokens: number,
  inputTokens = 0,
  level: ThinkingLevel = DEFAULT_THINKING_LEVEL,
): number {
  const capacity = contextCapacityFor(model, providerId)
  const reserve = thinkingReserveFor(providerId, model, level)
  let budget = Math.min(Math.max(desiredTokens, 512) + reserve, capacity.maxOutputTokens)
  if (inputTokens > 0) {
    // 输入与输出共享上下文：输出不能把总长度顶出模型上限。
    const available = Math.max(
      capacity.contextTokens - inputTokens - INPUT_SAFETY_TOKENS,
      512,
    )
    budget = Math.min(budget, available)
  }
  return Math.max(budget, 512)
}

/** 在统一请求封装里注入思考强度；未确认支持的模型保持不发送。 */
export function applyReasoningPolicy<
  T extends { model: string; reasoning_effort?: ReasoningEffort },
>(
  body: T,
  providerId: ProviderId,
  level: ThinkingLevel = DEFAULT_THINKING_LEVEL,
): T {
  const effort = reasoningEffortFor(providerId, body.model, level)
  const next: T = { ...body }
  if (effort) {
    next.reasoning_effort = effort
  } else {
    delete next.reasoning_effort
  }
  return next
}
