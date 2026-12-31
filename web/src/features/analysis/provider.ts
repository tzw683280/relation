import { reuse, type Tracking } from './reuse'
import { z } from 'zod'

import { logger } from '@/lib/logging/logger'
import { retryAfterMs, delay } from '@/lib/retry'
import { AppError } from '@/lib/errors'
import { signalTask, logTask } from '@/features/tasks/tasks'
import { invokeProvider } from '@/lib/device-credentials'
import { providerBaseUrl } from '@/features/provider-settings/connection'
import {
  loadProviderConfig,
  providerIdSchema,
  resolveFeatureSelection,
  type FeatureId,
  type ProviderConfig,
  type ProviderId,
} from '@/features/provider-settings/storage'
import { providerDisplayName, type ChatRequestBody } from '@/features/analysis/context'
import {
  applyReasoningPolicy,
  applyTemperaturePolicy,
  applyThinkingPolicy,
  DEFAULT_THINKING_LEVEL,
  type ThinkingLevel,
} from '@/features/analysis/model-params'
import { isDeprecatedModel } from '@/constants/deprecated-models'

/** 分析请求较长，单独使用更宽松的超时。 */
export const ANALYSIS_TIMEOUT_MS = 300_000

/**
 * 失败分类：
 * - auth / rate_limit / http / cors / network / timeout / aborted：请求层失败
 * - context_overflow：请求超出模型上下文（不可通过重试解决，必须减少输入）
 * - empty：HTTP 200 但正文为空（可能被内容过滤，也可能是供应商异常）
 * - truncated：输出被 max_tokens 截断
 * - invalid_json：返回体不是 JSON
 * - structure：返回 JSON 不符合 OpenAI 兼容结构
 */
export type CompletionFailureKind =
  | 'auth'
  | 'rate_limit'
  | 'http'
  | 'cors'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'context_overflow'
  | 'empty'
  | 'truncated'
  | 'invalid_json'
  | 'structure'

/** 供应商原始诊断信息：只保留结构字段，不记录聊天内容。 */
export interface CompletionDiagnostics {
  actualInput?: number | null
  actualOutput?: number | null
  writeTokens?: number | null
  reused?: boolean
  status: number
  model: string
  durationMs: number
  finishReason: string | null
  usage: { promptTokens: number; completionTokens: number } | null
  choices: number
  contentChars: number
  hasReasoning: boolean
  /** 供应商返回的思考 token 数（若有），用于判断输出预算是否被思考占用。 */
  reasoningTokens: number | null
  /** 供应商返回的缓存命中 token 数（若有）；未返回时为 null，不推断。 */
  cachedTokens: number | null
  contentType: string | null
  /** 实际发送的 temperature；未发送时为 null。 */
  temperature: number | null
  /** 实际发送的思考档位；模型不支持时为 null。 */
  thinkingLevel: ThinkingLevel | null
  /** 供应商拒绝思考参数后是否自动去参数重试过。 */
  thinkingParamsDropped: boolean
  /** 供应商返回的错误码或错误说明（截断到 200 字）。 */
  providerMessage: string | null
  /** 响应体的顶层字段名，用于判断结构差异，不包含正文。 */
  rootKeys: string[]
}

export interface CompletionSuccess {
  ok: true
  content: string
  latencyMs: number
  usage: { promptTokens: number; completionTokens: number }
  finishReason: string | null
  /** true 表示 finish_reason=length，输出已经不完整。 */
  truncated: boolean
  diagnostics: CompletionDiagnostics
}

export interface CompletionFailure {
  ok: false
  kind: CompletionFailureKind
  status?: number
  message: string
  diagnostics: CompletionDiagnostics
}

export type CompletionResult = CompletionSuccess | CompletionFailure

export interface ResolvedAnalysisProvider {
  config: ProviderConfig
  providerName: string
  /** 按「关系分析」功能默认模型解析出的实际 model ID。 */
  model: string
}

const PREFERRED_ORDER: readonly ProviderId[] = ['deepseek', 'zhipu', 'kimi', 'bailian']

/**
 * 按功能解析实际使用的供应商与模型：
 * 优先使用设置页为该功能指定的模型；未指定时退回第一个已配置供应商的默认模型。
 * 关系分析与沟通顾问各自独立，互不覆盖。
 */
export async function resolveFeatureProvider(
  feature: FeatureId,
): Promise<ResolvedAnalysisProvider | null> {
  const selection = await resolveFeatureSelection(feature)
  if (selection) {
    try {
      const config = await loadProviderConfig(selection.providerId)
      if (config && config.model && !isDeprecatedModel(selection.providerId, selection.model)) {
        return {
          config,
          providerName: providerDisplayName(selection.providerId),
          model: selection.model,
        }
      }
    } catch {
      logger.warn('feature_provider_unreadable', { providerId: selection.providerId, feature })
    }
  }

  for (const providerId of PREFERRED_ORDER) {
    if (!providerIdSchema.options.includes(providerId)) continue
    try {
      const config = await loadProviderConfig(providerId)
      if (config && config.model && !isDeprecatedModel(providerId, config.model)) {
        return { config, providerName: providerDisplayName(providerId), model: config.model }
      }
    } catch {
      // 单条配置损坏时继续尝试其它供应商，不在这里暴露细节。
      logger.warn('feature_provider_unreadable', { providerId, feature })
    }
  }
  return null
}

/**
 * 优先使用设置页为「关系分析」指定的模型；
 * 未指定时退回第一个已配置供应商的默认模型。未配置返回 null。
 */
export async function resolveAnalysisProvider(): Promise<ResolvedAnalysisProvider | null> {
  return resolveFeatureProvider('analysis')
}

const messageContentSchema = z.union([
  z.string(),
  z.array(
    z
      .object({
        type: z.string().optional(),
        // 有的兼容实现把分段正文放在 text 字符串里，有的放在 { value } 对象里。
        text: z.union([z.string(), z.object({ value: z.string() }).passthrough()]).optional(),
      })
      .passthrough(),
  ),
])

const completionResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z
          .object({
            content: messageContentSchema.nullable().optional(),
            // DeepSeek / Kimi 用 reasoning_content，部分兼容实现用 reasoning。
            reasoning_content: z.string().nullable().optional(),
            reasoning: z.string().nullable().optional(),
          })
          .passthrough()
          .optional(),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      reasoning_tokens: z.number().optional(),
      completion_tokens_details: z
        .object({ reasoning_tokens: z.number().optional() })
        .passthrough()
        .optional(),
      output_tokens_details: z
        .object({ reasoning_tokens: z.number().optional() })
        .passthrough()
        .optional(),
      // OpenAI 兼容实现与部分供应商的缓存命中字段。
      prompt_tokens_details: z
        .object({
          cached_tokens: z.number().optional(),
          cache_write_tokens: z.number().optional(),
          cache_creation_input_tokens: z.number().optional(),
        })
        .passthrough()
        .optional(),
      cached_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
      // DeepSeek 上下文缓存命中/miss 字段。
      prompt_cache_hit_tokens: z.number().optional(),
    })
    .optional(),
})

/** 兼容 content 为字符串或分段数组两种返回结构，避免只读错字段导致「假空正文」。 */
function extractContentValue(
  value: z.infer<typeof messageContentSchema> | null | undefined,
): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (part.type && /reasoning|thinking|redacted/i.test(part.type)) return ''
        if (typeof part.text === 'string') return part.text
        if (part.text && typeof part.text === 'object' && typeof part.text.value === 'string') {
          return part.text.value
        }
        return ''
      })
      .join('')
      .trim()
  }
  return ''
}

/** 不同供应商用 length / max_tokens / max_output_tokens 表示输出达到上限。 */
function isTruncatedFinish(reason: string | null): boolean {
  return reason === 'length' || reason === 'max_tokens' || reason === 'max_output_tokens'
}

const errorPayloadSchema = z.object({
  error: z
    .object({
      message: z.string().max(2000).optional(),
      code: z.union([z.string(), z.number()]).optional(),
      type: z.string().max(200).optional(),
    })
    .optional(),
  message: z.string().max(2000).optional(),
})

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** 读取供应商错误体中的说明，用于准确展示「模型不存在 / 无权限 / 上下文超限」。 */
async function readErrorDetail(response: Response): Promise<string | null> {
  try {
    const raw = await response.text()
    if (!raw.trim()) return null
    let parsed: unknown = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      return clip(raw.trim(), 200)
    }
    const result = errorPayloadSchema.safeParse(parsed)
    if (result.success) {
      const message = result.data.error?.message ?? result.data.message
      if (message && message.trim()) return clip(message.trim(), 200)
    }
    return null
  } catch {
    return null
  }
}

function emptyDiagnostics(
  model: string,
  status: number,
  startedAt: number,
  temperature: number | null = null,
  thinkingLevel: ThinkingLevel | null = null,
): CompletionDiagnostics {
  return {
    status,
    model,
    durationMs: Math.round(performance.now() - startedAt),
    finishReason: null,
    usage: null,
    choices: 0,
    contentChars: 0,
    hasReasoning: false,
    reasoningTokens: null,
    cachedTokens: null,
    contentType: null,
    temperature,
    thinkingLevel,
    thinkingParamsDropped: false,
    providerMessage: null,
    rootKeys: [],
  }
}

const THINKING_PARAM_PATTERN =
  /thinking|reasoning_effort|enable_thinking|thinking_budget|思考|推理强度/i

function hasThinkingParams(payload: Record<string, unknown>): boolean {
  return (
    'thinking' in payload ||
    'reasoning_effort' in payload ||
    'enable_thinking' in payload ||
    'thinking_budget' in payload
  )
}

function stripThinkingParams(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload }
  delete next.thinking
  delete next.reasoning_effort
  delete next.enable_thinking
  delete next.thinking_budget
  return next
}

const CONTEXT_PATTERN =
  /context[ _-]?(length|window|limit)|maximum context|too many tokens|token limit|prompt is too long|reduce the length|输入(内容)?过长|超出.{0,6}(上下文|长度)/i

/**
 * OpenAI 兼容的 chat/completions 直连调用。
 * 只发送请求体，不引入代理；错误按类别返回，由上层决定文案。
 */
export async function requestChatCompletion(args: {
  config: ProviderConfig
  strictThinking?: boolean
  tracking?: Tracking
  body: ChatRequestBody
  signal?: AbortSignal
  timeoutMs?: number
  /** 用户选择的思考档位；只影响支持对应参数的模型。 */
  thinkingLevel?: ThinkingLevel
}): Promise<CompletionResult> {
  const { config, body, signal } = args
  const timeoutMs = args.timeoutMs ?? ANALYSIS_TIMEOUT_MS
  const thinkingLevel = args.thinkingLevel ?? DEFAULT_THINKING_LEVEL
  // 兜底：即使旧任务或旧配置残留了已下线模型，也不会真正发往供应商。
  if (isDeprecatedModel(config.providerId, body.model)) {
    return {
      ok: false,
      kind: 'http',
      status: 0,
      message: `模型 ${body.model} 已下线，Relation 不会再向它发起请求；请在模型管理中改用当前受支持的模型。`,
      diagnostics: emptyDiagnostics(body.model, 0, performance.now()),
    }
  }
  // 统一在这里按「供应商 + 模型 + 用户档位」决定采样、思考开关与思考强度，调用方不再各自设置。
  const withTemperature = applyTemperaturePolicy(body, config.providerId)
  const withThinking = applyThinkingPolicy(withTemperature, config.providerId, thinkingLevel)
  const payload = applyReasoningPolicy(withThinking, config.providerId, thinkingLevel)
  // Kimi K3 系列官方已将 max_tokens 标记为弃用，改用 max_completion_tokens；
  // K2.5 / K2.6 仍使用 max_tokens。
  const useMaxCompletionTokens =
    config.providerId === 'kimi' &&
    ['kimi-k3', 'kimi-k3.1-pro'].includes(body.model.trim().toLowerCase())
  const buildPayload = (source: typeof payload): Record<string, unknown> =>
    useMaxCompletionTokens
      ? (() => {
          const { max_tokens: maxTokens, ...rest } = source
          return { ...rest, max_completion_tokens: maxTokens }
        })()
      : { ...source }
  let requestPayload = buildPayload(payload)
  const temperature = payload.temperature ?? null
  const sentThinkingLevel =
    payload.reasoning_effort || payload.enable_thinking || payload.thinking ? thinkingLevel : null
  if (signal?.aborted) {
    return {
      ok: false,
      kind: 'aborted',
      message: '分析已取消。',
      diagnostics: emptyDiagnostics(body.model, 0, performance.now(), temperature),
    }
  }

  if (args.tracking) {
    // A repaired response also satisfies the original task. Record each actual payload separately.
    const initial = args.tracking.initialRequest
    const logical = initial
      ? {
          ...requestPayload,
          messages: [body.messages[0], { role: 'user', content: initial.user }],
          [useMaxCompletionTokens ? 'max_completion_tokens' : 'max_tokens']: initial.maxTokens,
          response_format: 'json-object-with-bounded-repair-v1',
        }
      : requestPayload
    return reuse(
      args.tracking,
      config.providerId,
      body.model,
      [thinkingLevel, logical],
      requestPayload,
      () => requestChatCompletion({ ...args, tracking: undefined, strictThinking: true }),
      (content) => ({
        ok: true,
        content,
        latencyMs: 0,
        usage: { promptTokens: 0, completionTokens: 0 },
        finishReason: 'stop',
        truncated: false,
        diagnostics: {
          ...emptyDiagnostics(body.model, 200, performance.now(), temperature, sentThinkingLevel),
          reused: true,
        },
      }),
    )
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = window.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onAbort = () => {
    controller.abort()
  }
  signal?.addEventListener('abort', onAbort)
  const startedAt = performance.now()
  const url = `${providerBaseUrl(config.providerId)}/chat/completions`

  const sendOnce = (payloadToSend: Record<string, unknown>) => {
    controller.signal.throwIfAborted()
    // 本地引擎可用时由引擎读取 Key 并代理请求，浏览器不再直接持有/发送明文 Key。
    if (!config.apiKey) {
      return invokeProvider({
        providerId: config.providerId,
        endpoint: 'chat',
        payload: payloadToSend,
        signal: controller.signal,
      })
    }
    return fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payloadToSend),
      signal: controller.signal,
    })
  }

  // No replay after a dropped response or an ambiguous gateway error.
  let retries = 0
  const log = (reason: string, status?: number) => {
    const task = signalTask(signal)
    if (task) logTask(task, 'provider', reason, status, retries)
  }
  const send = async (payload: Record<string, unknown>) => {
    for (;;) {
      let response: Response
      try {
        response = await sendOnce(payload)
      } catch (e) {
        if (!(e instanceof AppError && e.context?.notSent === true) || retries >= 2) throw e
        log('not_sent', 503)
        await delay(750 * 2 ** retries++, controller.signal)
        continue
      }
      if (!response.ok) log('http', response.status)
      if (retries >= 2 || ![429, 503].includes(response.status)) return response
      const after = retryAfterMs(response.headers.get('retry-after'))
      const detail = await response
        .clone()
        .text()
        .catch(() => '')
      if (
        /quota|balance|insufficient|billing|payment|credit|invalid.model|invalid.api|unauthorized|permission|余额|欠费|额度|无权限|权限不足|每日|包月|账户|账号|认证|\b1113\b/i.test(
          detail,
        )
      )
        return response
      if (
        response.status === 503 &&
        !/overload|capacity|busy|temporarily unavailable|过载|繁忙|暂不可用/i.test(detail)
      )
        return response
      const pause = Math.max(1000 * 2 ** retries, after)
      if (pause > 30000 || performance.now() - startedAt + pause >= timeoutMs) return response
      retries++
      log('backoff', response.status)
      await delay(pause, controller.signal)
    }
  }
  try {
    let response = await send(requestPayload)
    let thinkingParamsDropped = false
    // 思考参数未被供应商接受时，去掉后重试一次，避免在未验证的供应商字段上直接失败。
    let consumedDetail: string | null = null
    if (response.status === 400) {
      const detail = await readErrorDetail(response)
      if (
        !args.strictThinking &&
        detail &&
        THINKING_PARAM_PATTERN.test(detail) &&
        hasThinkingParams(requestPayload)
      ) {
        thinkingParamsDropped = true
        requestPayload = stripThinkingParams(requestPayload)
        response = await send(requestPayload)
        logger.warn('analysis_thinking_params_dropped', {
          providerId: config.providerId,
          model: body.model,
        })
      } else {
        consumedDetail = detail
      }
    }
    const latencyMs = Math.round(performance.now() - startedAt)
    logger.info('analysis_provider_finished', {
      providerId: config.providerId,
      model: body.model,
      status: response.status,
      temperature,
      durationMs: latencyMs,
    })

    if (response.status === 401 || response.status === 403) {
      const detail = consumedDetail ?? (await readErrorDetail(response))
      return {
        ok: false,
        kind: 'auth',
        status: response.status,
        message: detail
          ? `供应商拒绝了该 API Key：${detail}`
          : '供应商拒绝了该 API Key，请在模型管理中重新配置后再试。',
        diagnostics: {
          ...emptyDiagnostics(
            body.model,
            response.status,
            startedAt,
            temperature,
            sentThinkingLevel,
          ),
          providerMessage: detail,
        },
      }
    }
    if (response.status === 429) {
      const detail = consumedDetail ?? (await readErrorDetail(response))
      return {
        ok: false,
        kind: 'rate_limit',
        status: response.status,
        message: '供应商限流或额度受限，请核对额度后稍后再试。',
        diagnostics: {
          ...emptyDiagnostics(
            body.model,
            response.status,
            startedAt,
            temperature,
            sentThinkingLevel,
          ),
          providerMessage: detail,
        },
      }
    }
    if (!response.ok) {
      const detail = consumedDetail ?? (await readErrorDetail(response))
      const overflow = response.status === 413 || (detail !== null && CONTEXT_PATTERN.test(detail))
      const hint =
        response.status === 404 || response.status === 400
          ? '请确认该模型 ID 存在且当前 Key 有权限。'
          : '请稍后重试或查看供应商状态页。'
      return {
        ok: false,
        kind: overflow ? 'context_overflow' : 'http',
        status: response.status,
        message: overflow
          ? `请求超出模型可接受的输入长度：${detail ?? `HTTP ${response.status}`}`
          : detail
            ? `供应商返回 HTTP ${response.status}：${detail}`
            : `供应商返回 HTTP ${response.status}，${hint}`,
        diagnostics: {
          ...emptyDiagnostics(
            body.model,
            response.status,
            startedAt,
            temperature,
            sentThinkingLevel,
          ),
          providerMessage: detail,
          thinkingParamsDropped,
        },
      }
    }

    const contentType = response.headers.get('content-type')
    const rawText = await response.text()
    let raw: unknown
    try {
      raw = JSON.parse(rawText.trim().replace(/^\uFEFF/, ''))
    } catch {
      return {
        ok: false,
        kind: 'invalid_json',
        status: response.status,
        message: `供应商返回的内容不是 JSON（content-type: ${contentType ?? '未知'}），已阻止展示。`,
        diagnostics: {
          ...emptyDiagnostics(body.model, response.status, startedAt, temperature),
          contentType,
          contentChars: rawText.length,
        },
      }
    }

    const rootKeys =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw).slice(0, 12) : []
    const parsed = completionResponseSchema.safeParse(raw)
    if (!parsed.success) {
      const rawError = (raw as { error?: { message?: unknown } }).error?.message
      const providerMessage = typeof rawError === 'string' ? clip(rawError, 200) : null
      return {
        ok: false,
        kind: 'structure',
        status: response.status,
        message: `供应商返回的 JSON 缺少 choices 或 message 字段（顶层字段：${rootKeys.join('、') || '无'}）。`,
        diagnostics: {
          ...emptyDiagnostics(body.model, response.status, startedAt, temperature),
          contentType,
          rootKeys,
          providerMessage,
        },
      }
    }

    const choice = parsed.data.choices[0]
    const finishReason = choice?.finish_reason?.trim().toLowerCase() ?? null
    const content = extractContentValue(choice?.message?.content)
    const reasoning = (
      choice?.message?.reasoning_content ??
      choice?.message?.reasoning ??
      ''
    ).trim()
    const usage = parsed.data.usage
    const usageInfo = usage
      ? {
          promptTokens: usage.prompt_tokens ?? usage.input_tokens ?? 0,
          completionTokens: usage.completion_tokens ?? usage.output_tokens ?? 0,
        }
      : null
    const reasoningTokens =
      usage?.completion_tokens_details?.reasoning_tokens ??
      usage?.output_tokens_details?.reasoning_tokens ??
      usage?.reasoning_tokens ??
      null
    const cachedTokens =
      (config.providerId === 'deepseek' ? usage?.prompt_cache_hit_tokens : undefined) ??
      usage?.prompt_tokens_details?.cached_tokens ??
      usage?.prompt_cache_hit_tokens ??
      usage?.cached_tokens ??
      null
    const diagnostics: CompletionDiagnostics = {
      status: response.status,
      model: body.model,
      durationMs: latencyMs,
      finishReason,
      usage: usageInfo,
      actualInput: usage?.prompt_tokens ?? usage?.input_tokens ?? null,
      actualOutput: usage?.completion_tokens ?? usage?.output_tokens ?? null,
      writeTokens:
        usage?.prompt_tokens_details?.cache_write_tokens ??
        usage?.prompt_tokens_details?.cache_creation_input_tokens ??
        usage?.cache_creation_input_tokens ??
        null,
      choices: parsed.data.choices.length,
      contentChars: content.length,
      hasReasoning: reasoning.length > 0 || (reasoningTokens ?? 0) > 0,
      reasoningTokens,
      cachedTokens,
      contentType,
      temperature,
      thinkingLevel: sentThinkingLevel,
      thinkingParamsDropped,
      providerMessage: null,
      rootKeys,
    }

    if (!content) {
      // 空响应绝不当作成功：区分截断、内容过滤与未知原因，便于用户判断。
      if (isTruncatedFinish(finishReason)) {
        const thinkingSpent = reasoning.length > 0 || (reasoningTokens ?? 0) > 0
        return {
          ok: false,
          kind: 'truncated',
          status: response.status,
          message: thinkingSpent
            ? `模型把 ${body.max_tokens} token 输出预算用于思考过程${
                reasoningTokens !== null ? `（思考 token=${reasoningTokens}）` : ''
              }，没有留下正文。可改用非思考模型，或在模型管理中调整思考强度后重试。`
            : `模型输出达到 ${body.max_tokens} token 上限且正文为空，已停止。`,
          diagnostics,
        }
      }
      const filtered = finishReason === 'content_filter' || finishReason === 'sensitive'
      return {
        ok: false,
        kind: 'empty',
        status: response.status,
        message: filtered
          ? `模型因内容策略过滤没有返回正文（finish_reason=${finishReason}）。`
          : `模型返回了空正文（finish_reason=${finishReason ?? '无'}，` +
            `输出 token=${usageInfo?.completionTokens ?? '未知'}，` +
            `推理内容=${reasoning.length > 0 ? '有但未作为结论使用' : '无'}）。`,
        diagnostics,
      }
    }

    return {
      ok: true,
      content,
      latencyMs,
      usage: usageInfo ?? { promptTokens: 0, completionTokens: 0 },
      finishReason,
      truncated: isTruncatedFinish(finishReason),
      diagnostics,
    }
  } catch (error) {
    log(timedOut ? 'timeout' : controller.signal.aborted ? 'cancelled' : 'unknown')
    if (controller.signal.aborted) {
      if (timedOut) {
        logger.warn('analysis_provider_timeout', { providerId: config.providerId })
        return {
          ok: false,
          kind: 'timeout',
          message: `请求超过 ${Math.round(timeoutMs / 1000)} 秒未完成，请检查网络后重试。`,
          diagnostics: emptyDiagnostics(body.model, 0, startedAt, temperature),
        }
      }
      return {
        ok: false,
        kind: 'aborted',
        message: '分析已取消。',
        diagnostics: emptyDiagnostics(body.model, 0, startedAt, temperature),
      }
    }
    const kind: CompletionFailureKind = error instanceof TypeError ? 'cors' : 'network'
    logger.warn('analysis_provider_failed', { providerId: config.providerId, status: 0 })
    return {
      ok: false,
      kind,
      message:
        kind === 'cors'
          ? '浏览器无法直接访问供应商接口，可能被 CORS 拦截。请在模型管理中确认可用后重试。'
          : '网络请求失败，请检查网络连接后重试。',
      diagnostics: emptyDiagnostics(body.model, 0, startedAt, temperature),
    }
  } finally {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export interface DiagnosticLine {
  label: string
  value: string
}

/** 把诊断信息整理成界面可展示的行；不包含聊天内容。 */
export function describeDiagnostics(diagnostics: CompletionDiagnostics): DiagnosticLine[] {
  const lines: DiagnosticLine[] = [
    { label: 'HTTP 状态', value: String(diagnostics.status || '无响应') },
    { label: '模型', value: diagnostics.model },
    {
      label: 'temperature',
      value: diagnostics.temperature === null ? '未发送' : String(diagnostics.temperature),
    },
    { label: '结束原因', value: diagnostics.finishReason ?? '未提供' },
  ]
  if (diagnostics.usage) {
    lines.push({
      label: 'Token',
      value: `输入 ${diagnostics.usage.promptTokens} / 输出 ${diagnostics.usage.completionTokens}`,
    })
  }
  if (diagnostics.cachedTokens !== null) {
    lines.push({ label: '缓存命中 Token', value: String(diagnostics.cachedTokens) })
  }
  if (diagnostics.thinkingLevel) {
    lines.push({
      label: '思考档位',
      value:
        diagnostics.thinkingLevel +
        (diagnostics.thinkingParamsDropped ? '（供应商拒绝，已降级）' : ''),
    })
  }
  lines.push({ label: '返回正文长度', value: `${diagnostics.contentChars} 字符` })
  if (diagnostics.hasReasoning) lines.push({ label: '推理内容', value: '有（未作为结论使用）' })
  if (diagnostics.contentType) lines.push({ label: 'Content-Type', value: diagnostics.contentType })
  if (diagnostics.rootKeys.length > 0) {
    lines.push({ label: '响应字段', value: diagnostics.rootKeys.join('、') })
  }
  if (diagnostics.providerMessage) {
    lines.push({ label: '供应商说明', value: diagnostics.providerMessage })
  }
  return lines
}
