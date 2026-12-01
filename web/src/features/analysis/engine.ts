import { apiRequest } from '@/lib/api-client'
import {
  AnalysisFailure,
  analyzeChunk,
  conversationStats,
  describeAnalysisFailure,
  fetchAllConversationMessages,
  generateReport,
  toSourceMessage,
  type AnalysisMemoryEntry,
  type AnalysisRequestLog,
  type AnalysisSourceMessage,
  type CloudReportContent,
} from '@/features/analysis/cloud-analysis'
import { planReading } from '@/features/analysis/capacity'
import { sortByTime } from '@/features/analysis/transcript'
import {
  getSession,
  updateSession,
  type AnalysisLastError,
  type AnalysisSession,
} from '@/features/analysis/sessions'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import type { ThinkingLevel } from '@/features/analysis/model-params'
import type { CloudMessage } from '@/features/import/cloud'

/**
 * 统一的关系分析引擎。
 *
 * 联系人详情与聊天文件上传都调用这里：
 * 1. readSession：容量判断 + 按需分段阅读，每段成功即持久化进度；
 * 2. writeSessionReport：基于全部阅读结果统一生成报告并保存。
 * 两步分开，保证「生成报告失败」不需要重新付费阅读。
 * 任何失败都不会推进阅读位置，也不会重复发送已成功的内容。
 */

/** 低于该条数不发起模型调用：宁可提示证据不足，也不生成空泛结论。 */
export const MIN_ANALYSIS_MESSAGES = 6

export type EnginePhase =
  | { kind: 'loading' }
  | {
      kind: 'reading'
      done: number
      total: number
      processedMessages: number
      totalMessages: number
    }
  | { kind: 'report'; step: 'merge' | 'report' }
  | { kind: 'saving' }

export interface EngineResult {
  reportId: string
  report: CloudReportContent
}

const PAGE_SIZE = 500

/** 按联系人读取全部会话的消息；服务端按 user_id 与 contact_id 过滤，不会混入其他人的记录。 */
export async function fetchAllContactMessages(
  token: string,
  contactId: string,
  signal?: AbortSignal,
): Promise<CloudMessage[]> {
  const items: CloudMessage[] = []
  let offset = 0
  let total = Number.POSITIVE_INFINITY
  for (;;) {
    const search = new URLSearchParams({
      contactId,
      limit: String(PAGE_SIZE),
      offset: String(offset),
    })
    const data = await apiRequest<{ items: CloudMessage[]; total: number }>(
      `/api/v1/messages?${search.toString()}`,
      { token, signal },
    )
    total = data.total
    items.push(...data.items)
    offset += data.items.length
    if (data.items.length === 0 || data.items.length < PAGE_SIZE || offset >= total) break
  }
  return items
}

/** 恢复会话所需的消息：文件来源用会话里保存的消息，联系人来源重新读取云端记录。 */
export async function loadSessionMessages(
  token: string,
  session: AnalysisSession,
  signal?: AbortSignal,
): Promise<AnalysisSourceMessage[]> {
  if (session.source === 'file') {
    // 列表与 PATCH 响应不携带消息正文，必要时按会话 ID 重新读取。
    const stored =
      session.messages && session.messages.length > 0
        ? session.messages
        : ((await getSession(token, session.id)).messages ?? [])
    return sortByTime(stored)
  }
  const rows = session.contactId
    ? await fetchAllContactMessages(token, session.contactId, signal)
    : session.conversationId
      ? await fetchAllConversationMessages(token, session.conversationId, signal)
      : []
  return sortByTime(rows.map(toSourceMessage))
}

function toLastError(error: unknown): AnalysisLastError {
  const view = describeAnalysisFailure(error)
  if (view) {
    return {
      stage: view.stage,
      kind: view.kind,
      title: view.title,
      detail: view.detail,
      snippet: view.snippet,
      diagnostics: view.diagnostics,
    }
  }
  return {
    stage: '分析',
    kind: 'http',
    title: '分析失败',
    detail: error instanceof Error ? error.message : '未知错误',
  }
}

function subjectOf(session: AnalysisSession): { subject: string; sourceLabel: string } {
  return {
    subject:
      session.source === 'file'
        ? `聊天文件「${session.title}」中的双方`
        : session.isGroup
          ? `群聊「${session.contactName ?? session.title}」中的互动`
          : `与「${session.contactName ?? session.title}」的一对一聊天`,
    sourceLabel:
      session.source === 'file' ? session.title : (session.conversationTitle ?? '云端聊天记录'),
  }
}

export interface RunSessionInput {
  token: string
  session: AnalysisSession
  provider: ResolvedAnalysisProvider
  /** 当前用户的思考档位；阅读与报告阶段都使用同一档位。 */
  thinkingLevel?: ThinkingLevel
  signal?: AbortSignal
  onPhase?: (phase: EnginePhase) => void
  onSession?: (session: AnalysisSession) => void
  /** 已完成消息数变化时回调，用于界面显示真实进度。 */
  onProgress?: (processed: number, total: number) => void
  /** 已读取的消息；用于避免同一流程内重复读取。 */
  messages?: AnalysisSourceMessage[]
}

export interface ReadSessionResult {
  session: AnalysisSession
  messages: AnalysisSourceMessage[]
}

/**
 * 阅读阶段：只读取与阅读记忆，不生成报告。
 * 全部读完后 cursor 等于消息总数，界面据此显示「生成关系分析」。
 */
export async function readSession(input: RunSessionInput): Promise<ReadSessionResult> {
  const { token, provider, signal } = input
  const { onPhase, onSession, onProgress } = input
  let session = input.session

  onPhase?.({ kind: 'loading' })
  const messages = input.messages ?? (await loadSessionMessages(token, session, signal))
  if (messages.length < MIN_ANALYSIS_MESSAGES) {
    throw new AnalysisFailure({
      stage: 'read',
      kind: 'insufficient',
      detail: `有效消息仅 ${messages.length} 条，少于 ${MIN_ANALYSIS_MESSAGES} 条的最低要求，无法生成可靠报告。`,
    })
  }

  const plan = planReading(messages, provider.model, {
    providerId: provider.config.providerId,
  })
  const requests: AnalysisRequestLog[] = [...(session.requests ?? [])]
  const pushRequest = (log: Omit<AnalysisRequestLog, 'at' | 'model'>) => {
    requests.push({ at: Date.now(), model: provider.model, ...log })
    if (requests.length > 200) requests.splice(0, requests.length - 200)
  }
  const { subject, sourceLabel } = subjectOf(session)

  let memory: AnalysisMemoryEntry[] = [...(session.memory ?? [])]
  let cursor = Math.min(session.cursor ?? 0, messages.length)

  // 已有阅读记忆时不再重读，即使当前模型一次能装下全部内容。
  const skipReading = memory.length === 0 && plan.singleShot
  if (skipReading) {
    cursor = messages.length
    session = await updateSession(token, session.id, {
      cursor,
      status: 'reading',
      messageTotal: messages.length,
      provider: provider.config.providerId,
      model: provider.model,
      lastError: null,
    })
    onSession?.(session)
    onProgress?.(cursor, messages.length)
    return { session, messages }
  }

  const startIndex = plan.ranges.findIndex((range) => range.to > cursor)
  const begin = startIndex === -1 ? plan.ranges.length : startIndex
  for (let index = begin; index < plan.ranges.length; index += 1) {
    const range = plan.ranges[index]
    if (!range) continue
    // 游标一定落在分段边界上；若外部写入的进度不在边界，也从游标处续读，避免重复发送。
    const from = Math.max(range.from, cursor)
    if (from >= range.to) continue
    const chunk = messages.slice(from, range.to)
    onPhase?.({
      kind: 'reading',
      done: index,
      total: plan.ranges.length,
      processedMessages: cursor,
      totalMessages: messages.length,
    })
    try {
      const result = await analyzeChunk({
        provider,
        subject,
        sourceLabel,
        chunk,
        index,
        total: plan.ranges.length,
        previous: memory[memory.length - 1] ?? null,
        signal,
        thinkingLevel: input.thinkingLevel,
        onRequest: pushRequest,
      })
      memory = [
        ...memory,
        {
          from,
          to: range.to,
          fromAt: chunk[0]?.timestamp ?? null,
          toAt: chunk[chunk.length - 1]?.timestamp ?? null,
          observations: result.observations,
          claims: result.claims,
        },
      ]
      cursor = range.to
    } catch (error) {
      const cancelled = error instanceof AnalysisFailure && error.kind === 'cancelled'
      try {
        session = await updateSession(token, session.id, {
          status: cancelled ? 'paused' : 'failed',
          lastError: toLastError(error),
          requests,
          provider: provider.config.providerId,
          model: provider.model,
          messageTotal: messages.length,
        })
        onSession?.(session)
      } catch {
        // 进度保存失败不应掩盖原始错误。
      }
      throw error
    }

    session = await updateSession(token, session.id, {
      cursor,
      memory,
      status: 'reading',
      requests,
      provider: provider.config.providerId,
      model: provider.model,
      messageTotal: messages.length,
      // 记录本批真正发送给模型的消息，供关系档案精确判断覆盖范围。
      analyzedMessageIds: chunk.map((message) => message.id),
      lastError: null,
    })
    onSession?.(session)
    onProgress?.(cursor, messages.length)
  }

  return { session, messages }
}

/**
 * 报告阶段：基于已持久化的阅读记忆统一生成报告。
 * 不发送已经阅读过的原始消息，报告失败可以单独重试。
 */
export async function writeSessionReport(input: RunSessionInput): Promise<EngineResult> {
  const { token, provider, signal } = input
  const { onPhase, onSession } = input
  let session = input.session

  const messages = input.messages ?? (await loadSessionMessages(token, session, signal))
  if (messages.length < MIN_ANALYSIS_MESSAGES) {
    throw new AnalysisFailure({
      stage: 'report',
      kind: 'insufficient',
      detail: `有效消息仅 ${messages.length} 条，无法生成报告。`,
    })
  }
  // 报告阶段沿用调用方给定的思考档位；未提供时由统一请求封装使用默认中档。
  const storedCursor = Math.min(session.cursor ?? 0, messages.length)
  if (storedCursor < messages.length) {
    throw new AnalysisFailure({
      stage: 'report',
      kind: 'insufficient',
      detail: `还有 ${messages.length - storedCursor} 条消息未被阅读，请先继续阅读再生成报告。`,
    })
  }

  const requests: AnalysisRequestLog[] = [...(session.requests ?? [])]
  const pushRequest = (log: Omit<AnalysisRequestLog, 'at' | 'model'>) => {
    requests.push({ at: Date.now(), model: provider.model, ...log })
    if (requests.length > 200) requests.splice(0, requests.length - 200)
  }
  const { subject, sourceLabel } = subjectOf(session)
  const stats = conversationStats(messages)

  // 真正调用模型前先持久化「综合生成中」：
  // 刷新或关闭页面后，服务端仍能区分「已读完」与「综合请求已发出但被中断」。
  session = await updateSession(token, session.id, {
    status: 'synthesizing',
    provider: provider.config.providerId,
    model: provider.model,
    messageTotal: messages.length,
    requests,
    lastError: null,
  })
  onSession?.(session)

  onPhase?.({ kind: 'report', step: 'report' })
  let generated
  try {
    generated = await generateReport({
      provider,
      messages,
      memories: session.memory ?? [],
      subject,
      sourceLabel,
      scope: {
        contactId: session.contactId,
        contactName: session.contactName ?? session.title,
        conversationId: session.conversationId,
        conversationTitle: session.conversationTitle ?? session.title,
        isGroup: session.isGroup,
        totalMessages: stats.total,
        analyzedMessages: messages.length,
        firstAt: stats.firstAt,
        lastAt: stats.lastAt,
      },
      signal,
      thinkingLevel: input.thinkingLevel,
      onRequest: pushRequest,
      onPhase: (phase) => onPhase?.({ kind: 'report', step: phase }),
    })
  } catch (error) {
    const cancelled = error instanceof AnalysisFailure && error.kind === 'cancelled'
    try {
      session = await updateSession(token, session.id, {
        status: cancelled ? 'paused' : 'failed',
        lastError: toLastError(error),
        requests,
      })
      onSession?.(session)
    } catch {
      // 忽略保存失败，保留原始错误。
    }
    throw error
  }

  return persistGeneratedReport({
    token,
    session,
    report: generated.report,
    requests,
    analyzedMessageIds: messages.map((message) => message.id),
    onPhase,
    onSession,
  })
}

/**
 * 保存已生成的报告：
 * 先把草稿写回任务（status=saving），再写入报告表；
 * 报告表保存失败时保留草稿，下次只需重试保存，不会再次调用模型。
 */
async function persistGeneratedReport(args: {
  token: string
  session: AnalysisSession
  report: CloudReportContent
  requests: AnalysisRequestLog[]
  /** 本次报告真正分析的消息；单次阅读时用于补齐覆盖记录。 */
  analyzedMessageIds?: string[]
  onPhase?: (phase: EnginePhase) => void
  onSession?: (session: AnalysisSession) => void
}): Promise<EngineResult> {
  const { token, session, report, requests, analyzedMessageIds, onPhase, onSession } = args
  onPhase?.({ kind: 'saving' })

  try {
    const saving = await updateSession(token, session.id, {
      status: 'saving',
      reportDraft: report,
      requests,
      lastError: null,
    })
    onSession?.(saving)
  } catch {
    // 草稿写入失败不阻塞正式保存；若正式保存也失败，只能重新生成。
  }

  const batchLabel =
    session.batchIndex !== null &&
    session.batchIndex !== undefined &&
    (session.batchTotal ?? 1) > 1
      ? `第 ${session.batchIndex + 1} 批 · `
      : ''
  const title = `${batchLabel}${session.contactName ?? session.title} · ${report.headline}`.slice(0, 300)
  try {
    const saved = await apiRequest<{ item: { id: string } }>('/api/v1/reports', {
      method: 'POST',
      token,
      body: {
        contactId: session.contactId,
        conversationId: session.conversationId,
        projectId: session.projectId,
        title,
        content: report,
        modelProvider: report.model.providerId,
        modelName: report.model.model,
        status: 'completed',
        reportKind: 'single',
      },
    })

    const completed = await updateSession(token, session.id, {
      status: 'completed',
      reportId: saved.item.id,
      requests,
      reportDraft: null,
      lastError: null,
      ...(analyzedMessageIds ? { analyzedMessageIds } : {}),
    })
    onSession?.(completed)
    return { reportId: saved.item.id, report }
  } catch (cause) {
    const failure = new AnalysisFailure({
      stage: 'save',
      kind: 'http',
      detail: `报告已生成，但保存到服务端失败：${
        cause instanceof Error ? cause.message : '未知错误'
      }。报告草稿已保留，可以只重试保存，不会再次调用模型。`,
      recoverable: true,
    })
    try {
      const failed = await updateSession(token, session.id, {
        status: 'saving',
        requests,
        lastError: toLastError(failure),
      })
      onSession?.(failed)
    } catch {
      // 忽略状态写入失败，保留原始错误。
    }
    throw failure
  }
}

/**
 * 只恢复保存：使用任务里已落库的报告草稿写入报告表，全程不调用模型。
 * 用于「报告已生成但保存失败」的情况。
 */
export async function saveSessionReport(input: {
  token: string
  session: AnalysisSession
  signal?: AbortSignal
  onPhase?: (phase: EnginePhase) => void
  onSession?: (session: AnalysisSession) => void
}): Promise<EngineResult> {
  let session = input.session
  if (!session.reportDraft) {
    session = await getSession(input.token, session.id)
  }
  const draft = session.reportDraft
  if (!draft) {
    throw new AnalysisFailure({
      stage: 'save',
      kind: 'insufficient',
      detail: '该任务没有已生成的报告草稿，无法只恢复保存；请重新生成报告。',
      recoverable: false,
    })
  }
  return persistGeneratedReport({
    token: input.token,
    session,
    report: draft,
    requests: session.requests ?? [],
    onPhase: input.onPhase,
    onSession: input.onSession,
  })
}

/** 一次跑完阅读与报告（联系人入口的默认流程）。 */
export async function runAnalysisSession(input: RunSessionInput): Promise<EngineResult> {
  if (input.session.status === 'completed' && input.session.reportId) {
    throw new AnalysisFailure({
      stage: 'report',
      kind: 'http',
      detail: '该分析任务已完成；如需重新分析，请新建一次分析记录。',
      recoverable: false,
    })
  }
  const read = await readSession(input)
  return writeSessionReport({ ...input, session: read.session, messages: read.messages })
}

/** 读取已保存的报告内容；用于会话完成后回看。 */
export async function loadSavedReport(
  token: string,
  reportId: string,
): Promise<{ id: string; title: string; content: unknown } | null> {
  try {
    const data = await apiRequest<{ item: { id: string; title: string; content: unknown } }>(
      `/api/v1/reports/${encodeURIComponent(reportId)}`,
      { token },
    )
    return data.item
  } catch {
    return null
  }
}
