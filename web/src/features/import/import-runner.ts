import {
  getCloudConversation,
  listCloudMessages,
  uploadMessages,
  upsertContact,
  upsertConversation,
} from './cloud'
import { fetchWechatMessages, listWechatSessions, toNormalizedMessage } from './wechat'
import {
  isJobActive,
  markJobActive,
  useImportJobStore,
  consumeImportIntent,
  type ImportJob,
} from './import-jobs'
import { AppError, errorCodes } from '@/lib/errors'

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
/**
 * 校验任务里持久化的会话 ID 仍然有效。
 *
 * conversationId 是数据库内部 ID，任务记录却会保存在本机并同步到云端：
 * 数据目录更换、会话被删除或数据库重建后，ID 会指向已经不存在的会话。
 * 只有 404 视为「已失效」，其它错误（网络/服务异常）继续抛出，避免把临时故障当成数据丢失。
 */
async function conversationStillExists(token: string, job: ImportJob): Promise<boolean> {
  try {
    const saved = await getCloudConversation(token, job.conversationId!)
    if (
      saved.externalId !== job.sessionId ||
      (job.contactId && job.contactId !== saved.contactId) ||
      saved.kind !== (job.kind === 'group' ? 'group' : 'direct')
    )
      throw new Error('原任务与本机会话不匹配，已暂停导入。')
    return true
  } catch (error) {
    if (error instanceof AppError && error.code === errorCodes.notFound) return false
    throw error
  }
}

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

    // 已记录的会话 ID 失效（数据源更换 / 会话被删除）时，旧进度对新会话没有意义：
    // 清空进度并以 sessionId 重新绑定，本次从头导入，已存在的消息仍按 externalId 去重。
    if (job.conversationId && !(await conversationStillExists(token, job))) {
      patch({
        conversationId: null,
        contactId: null,
        offset: 0,
        total: 0,
        read: 0,
        saved: 0,
        duplicates: 0,
        batches: 0,
        cloudTotal: null,
        lastError: null,
      })
      job = currentJob(jobId)
    }

    if (!job.conversationId) {
      let avatarUrl = job.avatarUrl
      if (!avatarUrl) {
        // 从云端或旧任务恢复的批次不带头像；复用本机助手已有的会话头像映射补全。
        try {
          const sessions = await listWechatSessions(token)
          avatarUrl = sessions.find((item) => item.username === job.sessionId)?.avatarUrl ?? null
        } catch {
          // 助手不可用时保持无头像，稍后由联系人头像补全统一处理。
        }
      }
      const contactId = await upsertContact(token, {
        externalId: job.sessionId,
        displayName: job.displayName,
        avatarUrl,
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
      if (page.isGroup !== (job.kind === 'group'))
        throw new Error('微信返回的会话类型与导入任务不一致，本批未保存。')
      total = page.total
      if (page.items.length === 0) break

      const messages = page.items.map((item) => {
        const normalized = toNormalizedMessage(item, page.displayName || job.displayName)
        return { ...normalized, metadata: { ...normalized.metadata, sessionId: job.sessionId } }
      })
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
