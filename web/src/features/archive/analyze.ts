import type { Scope } from '@/features/analysis/reuse'
import { providerDisplayName } from '@/features/analysis/context'
import type {
  AnalysisSourceMessage,
  CloudReportContent,
  ReportEvidence,
} from '@/features/analysis/cloud-analysis'
import { estimateTextTokens } from '@/features/analysis/capacity'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import { requestChatCompletion } from '@/features/analysis/provider'
import { outputBudgetFor, type ThinkingLevel } from '@/features/analysis/model-params'
import type { ProviderId } from '@/constants/providers'
import {
  buildChangeMessages,
  MAX_CHANGE_INPUT_CHARS,
  parseChangeResponse,
} from '@/features/archive/prompt'
import type { ArchiveBaseline, ArchiveChangeResult } from '@/features/archive/types'

/** 新增消息的一次变化检测；局部/显著变化时顺带产出阶段报告草稿。 */
export async function detectChange(args: {
  scope?: Scope
  resolved: ResolvedAnalysisProvider
  thinkingLevel: ThinkingLevel
  baseline: ArchiveBaseline
  messages: AnalysisSourceMessage[]
  memoryContext?: string | null
  signal?: AbortSignal
}): Promise<{
  result: ArchiveChangeResult
  usage: { promptTokens: number; completionTokens: number } | null
  latencyMs: number
}> {
  const chars = args.messages.reduce((sum, message) => sum + message.text.length, 0)
  if (chars > MAX_CHANGE_INPUT_CHARS) {
    throw new Error(
      `本次新增消息约 ${chars.toLocaleString('zh-CN')} 字，超过单次可安全分析的范围；请缩短本次新增的时间范围后重新导入分析。`,
    )
  }
  const startedAt = performance.now()
  const prompt = buildChangeMessages({
    baseline: args.baseline,
    messages: args.messages,
    memoryContext: args.memoryContext,
  })
  // 与人物风格分析一致：按本次实际输入估算占用，再把当前思考档位的预留叠加到正文预算上，
  // 避免思考型模型把共享输出预算全部用于推理而挤掉变化结果或阶段报告。
  const inputTokens = prompt.reduce(
    (sum, message) => sum + estimateTextTokens(message.content),
    0,
  )
  const result = await requestChatCompletion({
    tracking: args.scope && { ...args.scope, stage: 'archive-change', validate: (text) => {
      parseChangeResponse(text, new Set(args.messages.map((item) => item.id)))
      return true
    } },
    config: args.resolved.config,
    thinkingLevel: args.thinkingLevel,
    signal: args.signal,
    body: {
      model: args.resolved.model,
      messages: prompt,
      max_tokens: outputBudgetFor(
        args.resolved.config.providerId,
        args.resolved.model,
        6000,
        inputTokens,
        args.thinkingLevel,
      ),
      stream: false,
    },
  })
  if (!result.ok) throw new Error(result.message)
  if (result.truncated) {
    // 输出被截断时不保存任何阶段结果，避免把不完整内容当成正式报告。
    throw new Error('模型输出被截断，本次未保存阶段结果。请重试，或缩小本次新增消息的范围。')
  }
  return {
    result: parseChangeResponse(
      result.content,
      new Set(args.messages.map((item) => item.id)),
    ),
    usage: result.diagnostics.usage,
    latencyMs: Math.round(performance.now() - startedAt),
  }
}

function toEvidence(message: AnalysisSourceMessage): ReportEvidence {
  return {
    messageId: message.id,
    externalId: message.externalId,
    sender: message.sender,
    timestamp: message.timestamp,
    timeLabel: message.timeLabel,
    text: message.text,
  }
}

/** 把阶段报告草稿转换成与历史报告一致的展示结构，证据全部映射回原始消息。 */
export function buildStageReportContent(args: {
  result: ArchiveChangeResult
  messages: AnalysisSourceMessage[]
  contact: { id: string; name: string; conversationId: string | null; isGroup: boolean }
  providerId: ProviderId
  model: string
  latencyMs: number
  usage: { promptTokens: number; completionTokens: number } | null
}): CloudReportContent | null {
  const draft = args.result.stageReport
  if (!draft) return null
  const evidenceMap = new Map(args.messages.map((message) => [message.id, message]))
  const timestamps = args.messages
    .map((message) => message.timestamp)
    .filter((value): value is number => value !== null)

  const sections = draft.sections.map((section) => ({
    key: section.key as CloudReportContent['sections'][number]['key'],
    title: section.title,
    claims: section.claims.map((claim, index) => ({
      id: `${section.key}-${index + 1}`,
      conclusion: claim.conclusion,
      judgement: claim.judgement,
      note: claim.note,
      evidence: claim.evidenceIds
        .map((id) => evidenceMap.get(id))
        .filter((item): item is AnalysisSourceMessage => Boolean(item))
        .map(toEvidence),
    })),
  }))

  const totalClaims = sections.reduce((sum, section) => sum + section.claims.length, 0)
  return {
    version: 2,
    headline: draft.headline,
    overview: draft.overview,
    sections,
    limitations: args.result.uncertainty,
    segments: [
      {
        index: 0,
        messageCount: args.messages.length,
        fromAt: timestamps.length > 0 ? Math.min(...timestamps) : null,
        toAt: timestamps.length > 0 ? Math.max(...timestamps) : null,
        observations: args.result.dimensions.map((item) => `${item.label}：${item.summary}`),
        claims: totalClaims,
      },
    ],
    droppedClaims: 0,
    scope: {
      contactId: args.contact.id,
      contactName: args.contact.name,
      conversationId: args.contact.conversationId,
      conversationTitle: '新增阶段',
      isGroup: args.contact.isGroup,
      totalMessages: args.messages.length,
      analyzedMessages: args.messages.length,
      firstAt: timestamps.length > 0 ? Math.min(...timestamps) : null,
      lastAt: timestamps.length > 0 ? Math.max(...timestamps) : null,
    },
    model: {
      providerId: args.providerId,
      providerName: providerDisplayName(args.providerId),
      model: args.model,
      latencyMs: args.latencyMs,
      generatedAt: Date.now(),
      mode: 'live',
    },
    usage: {
      requests: 1,
      promptTokens: args.usage?.promptTokens ?? 0,
      completionTokens: args.usage?.completionTokens ?? 0,
    },
  }
}
