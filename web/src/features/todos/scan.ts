import { apiRequest } from '@/lib/api-client'
import { requireToken } from '@/features/auth/store'
import { planReading } from '@/features/analysis/capacity'
import {
  formatTime,
  toSourceMessage,
  type AnalysisSourceMessage,
} from '@/features/analysis/cloud-analysis'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import type { CloudMessage } from '@/features/import/cloud'
import { fetchMemoryContext } from '@/features/memory/api'
import { requestScanChunk, toCandidateInput } from '@/features/todos/ai'
import { createScanBatch, saveScanCandidates, updateScanBatch } from '@/features/todos/cloud'
import type { ScanBatch, ScanCheckpoint, ScanRange, ScanTarget } from '@/features/todos/types'

/**
 * 扫描编排：只有用户点击「开始扫描」并确认后才会执行。
 * 每个分块识别完立即保存候选；失败时显式标记批次失败，保留已识别结果。
 */

const PAGE_SIZE = 500
const MAX_MESSAGES_PER_CHUNK = 150

export interface ScanProgress {
  targetIndex: number
  targetCount: number
  targetName: string
  processed: number
  total: number
}

export interface RunScanInput {
  provider: ResolvedAnalysisProvider
  targets: ScanTarget[]
  range: ScanRange
  signal?: AbortSignal
  onProgress?: (progress: ScanProgress) => void
  /** 恢复已有批次时传入，避免重建任务与丢失检查点。 */
  batch?: ScanBatch
  checkpoint?: ScanCheckpoint | null
  /** 返回 pause/stop 表示用户希望在当前分块结束后停下。 */
  intent?: () => 'pause' | 'stop' | null
  onBatch?: (batch: ScanBatch) => void
}

export interface RunScanResult {
  batchId: string
  inserted: number
  duplicates: number
  skipped: number
  /** 失败或被中断的对象与原因；为空表示全部完成。 */
  failures: Array<{ targetName: string; message: string }>
  cancelled: boolean
  paused: boolean
  checkpoint: ScanCheckpoint
}

export class TodoScanFailure extends Error {
  readonly batchId: string | null

  constructor(message: string, batchId: string | null) {
    super(message)
    this.name = 'TodoScanFailure'
    this.batchId = batchId
  }
}

function rangeLabel(range: ScanRange, messages: AnalysisSourceMessage[]): string {
  if (range.mode === 'custom') {
    return `${formatTime(new Date(range.start).getTime())} ~ ${formatTime(
      new Date(range.end).getTime(),
    )}`
  }
  const first = messages[0]?.timestamp ?? null
  const last = messages[messages.length - 1]?.timestamp ?? null
  if (first === null || last === null) return '全部已导入消息'
  return `全部已导入消息（${formatTime(first)} ~ ${formatTime(last)}）`
}

/** 按会话分页读取指定时间范围内的真实消息，不设总量上限。 */
async function fetchTargetMessages(
  token: string,
  conversationId: string,
  range: ScanRange,
  signal?: AbortSignal,
): Promise<AnalysisSourceMessage[]> {
  const items: CloudMessage[] = []
  let offset = 0
  let total = Number.POSITIVE_INFINITY
  for (;;) {
    const search = new URLSearchParams({
      conversationId,
      limit: String(PAGE_SIZE),
      offset: String(offset),
    })
    if (range.mode === 'custom') {
      search.set('start', new Date(range.start).toISOString())
      search.set('end', new Date(range.end).toISOString())
    }
    const data = await apiRequest<{ items: CloudMessage[]; total: number }>(
      `/api/v1/messages?${search.toString()}`,
      { token, signal },
    )
    total = data.total
    items.push(...data.items)
    offset += data.items.length
    if (data.items.length === 0 || data.items.length < PAGE_SIZE || offset >= total) break
  }
  return items.map(toSourceMessage)
}

export async function runTodoScan(input: RunScanInput): Promise<RunScanResult> {
  const token = requireToken()
  const { provider, targets, range, signal, onProgress, intent, onBatch } = input
  if (targets.length === 0) throw new TodoScanFailure('请先选择扫描对象', null)

  const estimatedMessages = targets.reduce((sum, target) => sum + target.messageCount, 0)
  let batch = input.batch
  if (!batch) {
    batch = await createScanBatch(token, {
      targets: targets.map((target) => ({
        conversationId: target.conversationId,
        contactId: target.contactId,
        name: target.name,
        kind: target.kind,
        messageCount: target.messageCount,
      })),
      range,
      provider: provider.providerName,
      model: provider.model,
      messageCount: estimatedMessages,
    })
  }
  onBatch?.(batch)

  let inserted = batch.candidateCount ?? 0
  let duplicates = 0
  let skipped = 0
  const failures: Array<{ targetName: string; message: string }> = []
  const scanId = batch.id

  let checkpoint: ScanCheckpoint = {
    targetIndex: input.checkpoint?.targetIndex ?? batch.checkpoint?.targetIndex ?? 0,
    chunkIndex: input.checkpoint?.chunkIndex ?? batch.checkpoint?.chunkIndex ?? 0,
    processed: input.checkpoint?.processed ?? batch.checkpoint?.processed ?? 0,
  }

  const persist = async (
    status: 'running' | 'paused' | 'stopped' | 'cancelled' | 'completed',
    next: ScanCheckpoint,
  ): Promise<void> => {
    const updated = await updateScanBatch(token, scanId, {
      status,
      candidateCount: inserted,
      checkpoint: next,
      error: null,
    })
    batch = updated
    onBatch?.(updated)
  }

  /** 在批次/分块边界检查用户意图；返回非空表示任务已停在可恢复位置。 */
  const stopAtSafePoint = async (): Promise<RunScanResult | null> => {
    const reason = intent?.() ?? null
    if (!reason) {
      if (signal?.aborted) {
        await persist('cancelled', checkpoint)
        return {
          batchId: scanId,
          inserted,
          duplicates,
          skipped,
          failures,
          cancelled: true,
          paused: false,
          checkpoint,
        }
      }
      return null
    }
    const status = reason === 'pause' ? 'paused' : 'stopped'
    await persist(status, checkpoint)
    return {
      batchId: scanId,
      inserted,
      duplicates,
      skipped,
      failures,
      cancelled: reason === 'stop',
      paused: reason === 'pause',
      checkpoint,
    }
  }

  try {
    if (batch.status !== 'running') await persist('running', checkpoint)

    for (
      let targetIndex = checkpoint.targetIndex ?? 0;
      targetIndex < targets.length;
      targetIndex += 1
    ) {
      const paused = await stopAtSafePoint()
      if (paused) return paused

      const target = targets[targetIndex] as ScanTarget
      // 只对单一直接联系人读取其长期记忆；群聊不猜测归属，避免把多人信息混在一起。
      const memoryContext =
        target.kind === 'direct' && target.contactId
          ? await fetchMemoryContext(token, {
              kind: 'todos',
              contactId: target.contactId,
              maxChars: 800,
            })
              .then((context) => context.text || null)
              .catch(() => null)
          : null
      const messages = await fetchTargetMessages(token, target.conversationId, range, signal)
      if (messages.length === 0) {
        checkpoint = {
          targetIndex: targetIndex + 1,
          chunkIndex: 0,
          processed: checkpoint.processed ?? 0,
        }
        await persist('running', checkpoint)
        onProgress?.({
          targetIndex,
          targetCount: targets.length,
          targetName: target.name,
          processed: 0,
          total: 0,
        })
        continue
      }

      const plan = planReading(messages, provider.model, {
        maxMessagesPerChunk: MAX_MESSAGES_PER_CHUNK,
        providerId: provider.config.providerId,
      })
      // 即使全部消息能放进上下文，也按固定条数分块：
      // 单次请求更轻、进度更细，也避免一次输出过多导致截断。
      const chunks: Array<{ from: number; to: number }> = []
      for (const rangeItem of plan.ranges) {
        for (let from = rangeItem.from; from < rangeItem.to; from += MAX_MESSAGES_PER_CHUNK) {
          chunks.push({ from, to: Math.min(from + MAX_MESSAGES_PER_CHUNK, rangeItem.to) })
        }
      }
      const label = rangeLabel(range, messages)
      const startChunk = targetIndex === checkpoint.targetIndex ? (checkpoint.chunkIndex ?? 0) : 0
      let processed = startChunk > 0 ? (chunks[startChunk]?.from ?? 0) : 0

      for (let chunkIndex = startChunk; chunkIndex < chunks.length; chunkIndex += 1) {
        const pausedAtChunk = await stopAtSafePoint()
        if (pausedAtChunk) return pausedAtChunk

        const chunkRange = chunks[chunkIndex] as { from: number; to: number }
        const chunk = messages.slice(chunkRange.from, chunkRange.to)
        const tasks = await requestScanChunk({
          tracking: target.contactId
            ? { token, contactId: target.contactId, conversationId: target.conversationId }
            : undefined,
          provider,
          context: {
            targetName: target.name,
            targetKind: target.kind,
            selfAliases: target.selfAliases,
            rangeLabel: label,
            messages: chunk,
            memoryContext,
          },
          messageIds: chunk.map((message) => message.id),
          signal,
        })

        if (tasks.length > 0) {
          const saved = await saveScanCandidates(
            token,
            scanId,
            tasks.map((task) => toCandidateInput(task, target)),
          )
          inserted += saved.inserted
          duplicates += saved.duplicates
          skipped += saved.skipped
        }

        processed += chunk.length
        checkpoint = {
          targetIndex,
          chunkIndex: chunkIndex + 1,
          processed: (checkpoint.processed ?? 0) + chunk.length,
        }
        // 候选已写入后才推进检查点；中途取消最多重做当前分块，已保存候选会去重。
        await persist('running', checkpoint)
        onProgress?.({
          targetIndex,
          targetCount: targets.length,
          targetName: target.name,
          processed,
          total: messages.length,
        })
      }

      checkpoint = {
        targetIndex: targetIndex + 1,
        chunkIndex: 0,
        processed: checkpoint.processed ?? 0,
      }
      await persist('running', checkpoint)
    }

    checkpoint = { ...checkpoint, targetIndex: targets.length, chunkIndex: 0 }
    await persist('completed', checkpoint)
    return {
      batchId: scanId,
      inserted,
      duplicates,
      skipped,
      failures,
      cancelled: false,
      paused: false,
      checkpoint,
    }
  } catch (error) {
    const control = intent?.()
    const status =
      control === 'pause'
        ? 'paused'
        : control === 'stop'
          ? 'stopped'
          : signal?.aborted
            ? 'cancelled'
            : null
    if (status) {
      await persist(status, checkpoint)
      return {
        batchId: scanId,
        inserted,
        duplicates,
        skipped,
        failures,
        cancelled: status !== 'paused',
        paused: status === 'paused',
        checkpoint,
      }
    }
    const message = error instanceof Error ? error.message : '扫描失败，请重试'
    // 失败必须显式记录，已识别的候选保留并可在「待确认事项」中查看。
    await updateScanBatch(token, scanId, {
      status: 'failed',
      error: message.slice(0, 2000),
      candidateCount: inserted,
      checkpoint,
    })
    throw new TodoScanFailure(message, scanId)
  }
}
