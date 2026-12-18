import type { Scope } from '@/features/analysis/reuse'
import { estimateTextTokens } from '@/features/analysis/capacity'
import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { outputBudgetFor, type ThinkingLevel } from '@/features/analysis/model-params'
import { requestChatCompletion, type ResolvedAnalysisProvider } from '@/features/analysis/provider'
import {
  buildStylePrompt,
  parseStyleResponse,
  type StyleBatchResult,
} from '@/features/style/prompt'
import type { StyleProfile } from '@/features/style/types'

/**
 * 人物表达风格的单批模型请求。
 * 复用现有模型请求链路（供应商、参数策略、错误分类与 Key 读取），不新建接入。
 */
export async function analyzeStyleBatch(args: {
  scope?: Scope
  resolved: ResolvedAnalysisProvider
  thinkingLevel: ThinkingLevel
  contactName: string
  messages: AnalysisSourceMessage[]
  previous: StyleProfile | null
  batchIndex: number
  batchCount: number
  signal?: AbortSignal
}): Promise<{
  result: StyleBatchResult
  usage: { promptTokens: number; completionTokens: number } | null
  latencyMs: number
}> {
  const prompt = buildStylePrompt({
    contactName: args.contactName,
    messages: args.messages,
    previous: args.previous,
    batchIndex: args.batchIndex,
    batchCount: args.batchCount,
  })
  const inputTokens = estimateTextTokens(prompt.system) + estimateTextTokens(prompt.user)
  const startedAt = performance.now()
  const completion = await requestChatCompletion({
    tracking: args.scope && {
      ...args.scope,
      stage: 'style',
      validate: (text) => {
        parseStyleResponse(text, new Set(args.messages.map((item) => item.id)))
        return true
      },
    },
    config: args.resolved.config,
    body: {
      model: args.resolved.model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      max_tokens: outputBudgetFor(
        args.resolved.config.providerId,
        args.resolved.model,
        3200,
        inputTokens,
        args.thinkingLevel,
      ),
      stream: false,
    },
    thinkingLevel: args.thinkingLevel,
    signal: args.signal,
  })
  if (!completion.ok) throw new Error(completion.message)
  if (completion.truncated) {
    // 输出被截断时本批不保存，避免把不完整的风格档案当成完整结果。
    throw new Error('模型输出被截断，本批风格结果未保存。请重试或缩小批次。')
  }
  const validIds = new Set(args.messages.map((message) => message.id))
  return {
    result: parseStyleResponse(completion.content, validIds),
    usage: completion.diagnostics.usage,
    latencyMs: Math.round(performance.now() - startedAt),
  }
}
