import {
  listCloudMessages,
  uploadMessages,
  upsertContact,
  upsertConversation,
} from './cloud'
import { fetchWechatMessages, toNormalizedMessage } from './wechat'
import { isJobActive, markJobActive, useImportJobStore, consumeImportIntent, type ImportJob } from './import-jobs'

/**
 * 单批读取与保存上限。
 * 与本机助手 /wechat/messages 允许的最大单次 limit 一致；它不是整个会话的总量上限，
 * 会话有多少条符合筛选条件的消息就分多少批读完。
 */
export const BATCH_SIZE = 1000

function currentJob(id: string): ImportJob {
  const job = useImportJobStore.getState().jobs.find((item) => item.id === id)
  if (!job) throw new Error('导入任务记录不存在')
  return job
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '导入失败，请重试'
}

/**
 * 逐批读取并立即保存，直到该会话全部符合条件的消息处理完成。
 *
 * - 每批保存成功后写入任务记录（offset / 已读 / 已保存 / 批次）后才进入下一批；
 * - 中断后再次调用会从记录的 offset 继续，已保存的批次不会重读或覆盖；
 * - 已存在的消息由云端 externalId 幂等去重，计入重复跳过；
 * - 全部读完后再核对读取数、保存数与云端数量，不一致时标记为 incomplete。
 */
export async function runImportJob(token: string, jobId: string): Promise<ImportJob> {
  if (isJobActive(jobId)) return currentJob(jobId)

  const initial = currentJob(jobId)
  if (initial.status === 'completed' && initial.total > 0 && initial.offset >= initial.total) {
    return initial
  }

  markJobActive(jobId, true)
  const patch = (value: Partial<ImportJob>) => useImportJobStore.getState().patch(jobId, value)

  /** 在当前批次成功写入后应用暂停/停止意图；返回 true 表示任务已停在安全边界。 */
  const applyControlIntent = (): boolean => {
    const intent = consumeImportIntent(jobId)
    if (!intent) return false
    patch({
      status: intent === 'pause' ? 'paused' : 'stopped',
      lastError: null,
      finishedAt: null,
    })
    return true
  }

  patch({ status: 'running', lastError: null, finishedAt: null })

  try {
    let job = currentJob(jobId)
    if (!job.conversationId) {
      const contactId = await upsertContact(token, {
        externalId: job.sessionId,
        displayName: job.displayName,
        avatarUrl: job.avatarUrl,
      })
      const conversationId = await upsertConversation(
        token,
        {
          externalId: job.sessionId,
          title: job.displayName,
          kind: job.kind === 'group' ? 'group' : 'direct',
          metadata: { source: 'wechat', importedAt: new Date().toISOString(), range: job.range },
        },
        contactId,
      )
      patch({ contactId, conversationId })
      job = currentJob(jobId)
    }
    const conversationId = job.conversationId
    if (!conversationId) throw new Error('云端会话创建失败')

    let { offset, total, read, saved, duplicates, batches } = job

    for (;;) {
      // 只在本批消息成功写入云端后检查，避免出现「已读未存」的中间态。
      if (applyControlIntent()) return currentJob(jobId)
      const page = await fetchWechatMessages(token, {
        session: job.sessionId,
        start: job.range.start,
        end: job.range.end,
        limit: BATCH_SIZE,
        offset,
      })
      // 每批响应都带该会话符合筛选条件的消息总数，用它作为本次任务的总量基准。
      total = page.total
      if (page.items.length === 0) break

      const messages = page.items.map((item) =>
        toNormalizedMessage(item, page.displayName || job.displayName),
      )
      // 本批立即保存；保存失败会抛出，offset 不前进，下次从这一批重试。
      const result = await uploadMessages(token, conversationId, messages)
      offset += messages.length
      read += messages.length
      saved += result.imported
      duplicates += result.duplicates
      batches += 1
      patch({ offset, total, read, saved, duplicates, batches })

      if (offset >= total) break
    }

    // 最后一批之后也尊重暂停/停止请求，避免用户看到「已完成」。
    if (applyControlIntent()) return currentJob(jobId)

    const latest = currentJob(jobId)
    let cloudTotal: number | null = null
    let cloudError: string | null = null
    try {
      const cloud = await listCloudMessages(token, { conversationId, limit: 1 })
      cloudTotal = cloud.total
    } catch (error) {
      cloudError = messageOf(error)
    }

    const sent = latest.saved + latest.duplicates
    const countsMatch =
      latest.read === latest.total &&
      latest.read === sent &&
      (cloudTotal === null ? false : cloudTotal >= latest.read)
    const complete = latest.total === 0 ? latest.read === 0 : countsMatch

    patch({
      cloudTotal,
      status: complete ? 'completed' : 'incomplete',
      finishedAt: Date.now(),
      lastError: complete
        ? null
        : cloudError
          ? `已读取 ${latest.read} 条，但云端数量核对失败：${cloudError}`
          : `数量核对不一致：实际总数 ${latest.total} / 已读取 ${latest.read} / 已保存 ${latest.saved} / 重复跳过 ${latest.duplicates} / 云端 ${cloudTotal ?? '未知'}`,
    })
    return currentJob(jobId)
  } catch (error) {
    const intent = consumeImportIntent(jobId)
    if (intent) {
      patch({
        status: intent === 'pause' ? 'paused' : 'stopped',
        lastError: null,
        finishedAt: null,
      })
      return currentJob(jobId)
    }
    patch({
      status: 'failed',
      failed: currentJob(jobId).failed + 1,
      lastError: messageOf(error),
    })
    throw error
  } finally {
    markJobActive(jobId, false)
  }
}
