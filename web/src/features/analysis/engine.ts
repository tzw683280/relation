import { historyForReport } from './contact-history'
import { digest, type Scope } from './reuse'
import { retryLocal } from '@/lib/retry'
import { apiRequest } from '@/lib/api-client'
import {
  analysisProfile,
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
import { distillFocus } from '@/features/analysis/focus'
import { sortByTime } from '@/features/analysis/transcript'
import {
  getSession,
  updateSession,
  type AnalysisLastError,
  type AnalysisSession,
} from '@/features/analysis/sessions'
import type { CompletionDiagnostics, ResolvedAnalysisProvider } from '@/features/analysis/provider'
import type { ThinkingLevel } from '@/features/analysis/model-params'
import type { CloudMessage } from '@/features/import/cloud'
import { sha256Hex } from '@/lib/vault/crypto'

/**
 * 统一的关系分析引擎。
 *
 * 联系人详情与聊天文件上传都调用这里：
 * 1. readSession：容量判断 + 按需分段阅读，每段成功即持久化进度；
 * 2. writeSessionReport：基于全部阅读结果统一生成报告并保存。
 * 两步分开，保证「生成报告失败」不需要重新付费阅读。
 * 局部格式失败可跳过并记入局限；已经保存的分段不会重复发送。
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
  | { kind: 'report'; step: 'merge' | 'report'; done?: number; total?: number }
  | { kind: 'saving' }

export interface EngineResult {
  reportId: string
  report: CloudReportContent
  analyzedMessageIds?: string[]
}

const PAGE_SIZE = 500

function sourceHash(messages: AnalysisSourceMessage[]): Promise<string> {
  return sha256Hex(
    new TextEncoder().encode(
      JSON.stringify(
        messages.map((message) => [
          message.id,
          message.externalId,
          message.timestamp,
          message.timeLabel,
          message.sender,
          message.senderIsSelf,
          message.text,
          message.kind ?? null,
          message.typeName ?? null,
        ]),
      ),
    ),
  )
}

function changedSource(stage: 'read' | 'report' | 'save'): AnalysisFailure {
  return new AnalysisFailure({
    stage,
    kind: 'source_changed',
    detail:
      '原始记录已变化、缺失或与已保存的阅读进度不一致。请保留现有报告，重新选择当前记录创建分析任务。',
  })
}

async function readingProfile(input: RunSessionInput) {
  const { provider, session } = input
  const hash = await analysisProfile([
    provider.config.providerId,
    provider.model,
    input.thinkingLevel,
    session.focus,
    subjectOf(session),
    input.memoryContext,
    input.imageContext,
  ])
  if (session.memory.some((part) => part.compatibilityHash && part.compatibilityHash !== hash)) {
    throw new Error(
      '任务的阅读背景、图片或设置已变化，请恢复原背景或另建任务，已保存进度仍然保留。',
    )
  }
  return hash
}

async function verifyMemorySource(
  messages: AnalysisSourceMessage[],
  session: AnalysisSession,
  stage: 'read' | 'report',
) {
  let previousEnd = 0
  if (
    session.cursor > messages.length ||
    new Set(messages.map((message) => message.id)).size !== messages.length
  ) {
    throw changedSource(stage)
  }
  for (const memory of session.memory ?? []) {
    if (
      memory.from !== previousEnd ||
      memory.to <= memory.from ||
      memory.to > session.cursor ||
      messages[memory.from]?.timestamp !== memory.fromAt ||
      messages[memory.to - 1]?.timestamp !== memory.toAt
    )
      throw changedSource(stage)
    if (
      memory.sourceHash &&
      (await sourceHash(messages.slice(memory.from, memory.to))) !== memory.sourceHash
    ) {
      throw changedSource(stage)
    }
    previousEnd = memory.to
  }
  if (previousEnd && previousEnd !== session.cursor) throw changedSource(stage)
}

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
    const data = await retryLocal(
      () =>
        apiRequest<{ items: CloudMessage[]; total: number }>(
          `/api/v1/messages?${search.toString()}`,
          { token, signal },
        ),
      signal,
    )
    total = data.total
    items.push(...data.items)
    offset += data.items.length
    if (offset >= total) break
    if (!data.items.length) throw new Error('消息分页不完整，请核对会话后重试')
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
  const contactInput =
    session.contactInput ??
    (session.fingerprint.startsWith('contact:v2:')
      ? (await getSession(token, session.id)).contactInput
      : undefined)
  if (contactInput) {
    const items = new Map<string, CloudMessage>()
    for (let index = 0; index < contactInput.messageIds.length; index += 200) {
      const ids = contactInput.messageIds.slice(index, index + 200)
      const query = new URLSearchParams({ ids: ids.join(',') })
      if (session.contactId) query.set('contactId', session.contactId)
      if (session.conversationId) query.set('conversationId', session.conversationId)
      const data = await retryLocal(
        () =>
          apiRequest<{ items: CloudMessage[] }>(`/api/v1/messages?${query}`, {
            token,
            signal,
          }),
        signal,
      )
      for (const item of data.items) {
        if (
          item.contactId !== session.contactId ||
          (session.conversationId && item.conversationId !== session.conversationId)
        ) {
          throw changedSource('read')
        }
        items.set(item.id, item)
      }
    }
    return contactInput.messageIds.map((id) => {
      const message = items.get(id)
      if (!message) throw changedSource('read')
      return toSourceMessage(message)
    })
  }
  if (session.fingerprint.startsWith('contact:v2:')) throw changedSource('read')
  const rows = session.contactId
    ? await fetchAllContactMessages(token, session.contactId, signal)
    : session.conversationId
      ? await fetchAllConversationMessages(token, session.conversationId, signal)
      : []
  return sortByTime(rows.map(toSourceMessage))
}

function reuseScope(token: string, session: AnalysisSession): Scope {
  return {
    token,
    contactId: session.contactId,
    sessionId: session.id,
    context: [
      session.source,
      session.conversationId,
      session.fileChecksum,
      session.projectId,
      session.focus,
      !session.contactId && !session.fileChecksum ? session.id : null,
    ],
  }
}

function minimumFor(session: AnalysisSession): number {
  return session.contactInput?.mode === 'incremental' && session.contactInput.historicalAnalyzed > 0
    ? 1
    : MIN_ANALYSIS_MESSAGES
}

/**
 * 持久化的失败诊断只保留状态码、耗时、模型名与摘要：
 * 供应商错误响应可能回显请求内容，因此不保存 detail 原文、providerMessage 与输出片段。
 */
function sanitizeDiagnostics(
  diagnostics: CompletionDiagnostics | null,
): CompletionDiagnostics | null {
  if (!diagnostics) return null
  return { ...diagnostics, providerMessage: null }
}

function toLastError(error: unknown): AnalysisLastError {
  const view = describeAnalysisFailure(error)
  if (view) {
    return {
      stage: view.stage,
      kind: view.kind,
      title: view.title,
      detail: view.title,
      diagnostics: sanitizeDiagnostics(view.diagnostics),
    }
  }
  return {
    stage: '分析',
    kind: 'http',
    title: '分析失败',
    detail: '分析失败',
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
  /** 当前联系人的长期记忆摘要；只作为背景，不改变输出结构。 */
  memoryContext?: string | null
  /** 已提取图片的视觉描述；只作为文字证据补充，不占用报告输出预算。 */
  imageContext?: string | null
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
  await verifyMemorySource(messages, session, 'read')
  const compatibilityHash = await readingProfile(input)
  const minimum = minimumFor(session)
  if (messages.length < minimum) {
    throw new AnalysisFailure({
      stage: 'read',
      kind: 'insufficient',
      detail: `有效消息仅 ${messages.length} 条，少于 ${minimum} 条的最低要求，无法生成可靠报告。`,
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
  // 本次重点分析保存在会话上：增量分析继续沿用，修改重点只影响新的任务。
  const focus = distillFocus(session.focus ?? { text: '', presets: [] })

  let memory: AnalysisMemoryEntry[] = [...(session.memory ?? [])]
  let cursor = Math.min(session.cursor ?? 0, messages.length)
  const gap = memory.findIndex((entry) => entry.skipped)
  if (gap !== -1) {
    cursor = memory[gap]!.from
    memory = memory.slice(0, gap)
  }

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
    return { session: { ...session, contactInput: input.session.contactInput }, messages }
  }

  const startIndex = plan.ranges.findIndex((range) => range.to > cursor)
  const begin = startIndex === -1 ? plan.ranges.length : startIndex
  for (let index = begin; index < plan.ranges.length; index += 1) {
    signal?.throwIfAborted()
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
    const entry = {
      from,
      to: range.to,
      fromAt: chunk[0]?.timestamp ?? null,
      toAt: chunk[chunk.length - 1]?.timestamp ?? null,
      compatibilityHash,
      sourceHash: await sourceHash(chunk),
    }

    try {
      const scope = reuseScope(token, session)
      const result = await analyzeChunk({
        reuseScope: { ...scope, context: [scope.context, entry.sourceHash, await digest(chunk)] },
        provider,
        subject,
        sourceLabel,
        chunk,
        index,
        total: plan.ranges.length,
        previous: memory[memory.length - 1] ?? null,
        focus,
        memoryContext: input.memoryContext ?? null,
        imageContext: input.imageContext ?? null,
        signal,
        thinkingLevel: input.thinkingLevel,
        onRequest: pushRequest,
      })
      memory = [
        ...memory,
        {
          ...entry,
          observations: result.observations,
          claims: result.claims,
          ...(result.background ? { background: result.background } : {}),
          ...(result.interaction ? { interaction: result.interaction } : {}),
          ...(result.events?.length ? { events: result.events } : {}),
          ...(result.unresolved?.length ? { unresolved: result.unresolved } : {}),
          ...(result.updates?.length ? { updates: result.updates } : {}),
          ...(result.quotes?.length ? { quotes: result.quotes } : {}),
        },
      ]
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
        // 保留导致任务中断的错误。
      }
      throw error
    }
    cursor = range.to

    session = await retryLocal(() =>
      updateSession(token, session.id, {
        cursor,
        memory,
        status: 'reading',
        requests,
        provider: provider.config.providerId,
        model: provider.model,
        messageTotal: messages.length,
        // 记录本批真正发送给模型的消息，供关系档案精确判断覆盖范围。
        analyzedMessageIds: chunk.map((message) => message.id),
        dependsOn:
          session.source === 'contact' && memory.at(-2)?.observations.length
            ? messages[memory.at(-2)!.from]?.id
            : undefined,
        lastError: null,
      }),
    )
    onSession?.(session)
    onProgress?.(cursor, messages.length)
    signal?.throwIfAborted()
  }

  return { session: { ...session, contactInput: input.session.contactInput }, messages }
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
  await verifyMemorySource(messages, session, 'report')
  await readingProfile(input)
  if (messages.length < minimumFor(session)) {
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
  // 本次重点分析保存在会话上：增量分析继续沿用，修改重点只影响新的任务。
  const focus = distillFocus(session.focus ?? { text: '', presets: [] })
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
  const incomplete = session.memory?.findIndex((entry) => entry.skipped) ?? -1
  let generated
  try {
    if (incomplete >= 0) {
      throw new AnalysisFailure({
        stage: 'report',
        kind: 'structure',
        detail: '有未完成的阅读片段，请继续阅读后再生成报告。',
      })
    }
    generated = await generateReport({
      history: await historyForReport(token, input.session),
      reuseScope: {
        ...reuseScope(token, session),
        force: input.session.contactInput?.mode === 'full',
      },
      provider,
      messages,
      memories: session.memory ?? [],
      subject,
      sourceLabel,
      focus,
      memoryContext: input.memoryContext ?? null,
      imageContext: input.imageContext ?? null,
      scope: {
        contactId: session.contactId,
        contactName: session.contactName ?? session.title,
        conversationId: session.conversationId,
        conversationTitle: session.conversationTitle ?? session.title,
        isGroup: session.isGroup,
        totalMessages: stats.total,
        analyzedMessages: messages.length,
        historicalAnalyzedMessages:
          input.session.contactInput?.mode === 'incremental'
            ? input.session.contactInput.historicalAnalyzed
            : undefined,
        firstAt: stats.firstAt,
        lastAt: stats.lastAt,
      },
      signal,
      thinkingLevel: input.thinkingLevel,
      onRequest: pushRequest,
      onPhase: (phase, done, total) => onPhase?.({ kind: 'report', step: phase, done, total }),
    })
  } catch (error) {
    const cancelled = error instanceof AnalysisFailure && error.kind === 'cancelled'
    try {
      session = await updateSession(token, session.id, {
        status: cancelled ? 'paused' : 'failed',
        ...(incomplete >= 0
          ? {
              cursor: session.memory[incomplete]!.from,
              memory: session.memory.slice(0, incomplete),
            }
          : {}),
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
    report: { ...generated.report, sourceHash: await sourceHash(messages) },
    requests,
    analyzedMessageIds: coveredMessageIds(messages, session.memory ?? []),
    onPhase,
    onSession,
  })
}

function coveredMessageIds(
  messages: AnalysisSourceMessage[],
  memory: AnalysisMemoryEntry[],
): string[] {
  if (!memory.length) return messages.map((message) => message.id)
  return memory.flatMap((entry) =>
    entry.skipped ? [] : messages.slice(entry.from, entry.to).map((message) => message.id),
  )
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
  // Roll up the durable provider receipts, never the bounded diagnostics or token estimates.
  // Metering outages cannot block the report draft or its eventual save.
  type Row = Record<
    'requests' | 'missing_usage' | 'input' | 'output' | 'reasoning' | 'cached',
    string | null
  >
  const meter = await apiRequest<{ items: Row[] }>(
    '/api/v1/analysis/sessions/calls/usage?sessionId=' + session.id,
    { token },
  ).catch(() => null)
  if (meter?.items?.length) {
    const sum = (field: keyof Row) => meter.items.reduce((n, row) => n + Number(row[field]), 0)
    report.usage = {
      sessionTotal: true,
      requests: sum('requests'),
      missingUsage: sum('missing_usage'),
      promptTokens: sum('input'),
      completionTokens: sum('output'),
      reasoningTokens: meter.items.some((r) => r.reasoning != null) ? sum('reasoning') : undefined,
      cachedTokens: meter.items.some((r) => r.cached != null) ? sum('cached') : undefined,
    }
  }
  onPhase?.({ kind: 'saving' })

  let draftSaved = false
  try {
    const saving = await retryLocal(() =>
      updateSession(token, session.id, {
        status: 'saving',
        reportDraft: report,
        requests,
        lastError: null,
      }),
    )
    draftSaved = true
    onSession?.(saving)
  } catch {
    // 正式保存也失败时，随失败状态补写草稿，不重跑模型。
  }

  const batchLabel =
    session.batchIndex !== null && session.batchIndex !== undefined && (session.batchTotal ?? 1) > 1
      ? `第 ${session.batchIndex + 1} 批 · `
      : ''
  const title = `${batchLabel}${session.contactName ?? session.title} · ${report.headline}`.slice(
    0,
    300,
  )
  try {
    const saved = await retryLocal(() =>
      apiRequest<{ item: { id: string } }>('/api/v1/reports', {
        method: 'POST',
        token,
        body: {
          analysisSessionId: session.id,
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
      }),
    )

    const completed = await retryLocal(() =>
      updateSession(token, session.id, {
        status: 'completed',
        reportId: saved.item.id,
        requests,
        reportDraft: null,
        lastError: null,
        ...(analyzedMessageIds ? { analyzedMessageIds } : {}),
      }),
    )
    onSession?.(completed)
    return { reportId: saved.item.id, report, analyzedMessageIds }
  } catch (cause) {
    // A lost PATCH response may hide a committed transaction. Never downgrade that session.
    try {
      const current = await getSession(token, session.id)
      if (
        current?.status === 'completed' &&
        current.reportId &&
        current.fingerprint === session.fingerprint
      ) {
        onSession?.(current)
        return { reportId: current.reportId, report, analyzedMessageIds }
      }
    } catch {
      /* Offline: the draft and idempotent report ID are the recovery path. */
    }
    const failure = new AnalysisFailure({
      stage: 'save',
      kind: 'http',
      detail: `报告已生成，但保存到服务端失败：${
        cause instanceof Error ? cause.message : '未知错误'
      }。请先恢复本机服务并重试保存。`,
      recoverable: true,
    })
    try {
      const failed = await updateSession(token, session.id, {
        status: 'saving',
        ...(!draftSaved ? { reportDraft: report } : {}),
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
  let analyzedMessageIds: string[] | undefined
  if (draft.sourceHash) {
    const messages = await loadSessionMessages(input.token, session, input.signal)
    if ((await sourceHash(messages)) !== draft.sourceHash) throw changedSource('save')
    analyzedMessageIds = coveredMessageIds(messages, session.memory ?? [])
  }
  return persistGeneratedReport({
    token: input.token,
    session,
    report: draft,
    requests: session.requests ?? [],
    analyzedMessageIds,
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
  if (input.session.status === 'saving') {
    return saveSessionReport(input)
  }
  input.signal?.throwIfAborted()
  const read = await readSession(input)
  input.signal?.throwIfAborted()
  return writeSessionReport({ ...input, session: read.session, messages: read.messages })
}

/** 读取已保存的报告内容；用于会话完成后回看。 */
export async function loadSavedReport(
  token: string,
  reportId: string,
): Promise<{ id: string; title: string; content: unknown; contactId?: string | null } | null> {
  try {
    const data = await apiRequest<{
      item: { id: string; title: string; content: unknown; contactId?: string | null }
    }>(`/api/v1/reports/${encodeURIComponent(reportId)}`, { token })
    return data.item
  } catch {
    return null
  }
}
