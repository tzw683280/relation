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
import { retryLog } from '@/features/tasks/tasks'
import { retryLocal } from '@/lib/retry'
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
 * - 已存在的消息由本机 externalId 幂等去重，计入重复跳过；
 * - 全部读完后再核对读取数、保存数与本机数量，不一致时标记为 incomplete。
 */
/**
 * 校验任务里持久化的会话 ID 仍然有效。
 *
 * conversationId 是数据库内部 ID，任务进度同时保存在前端与本机 API：
 * 数据目录更换、会话被删除或数据库重建后，ID 会指向已经不存在的会话。
 * 只有 404 视为「已失效」，其它错误（网络/服务异常）继续抛出，避免把临时故障当成数据丢失。
 */
async function conversationStillExists(token: string, job: ImportJob): Promise<boolean> {
  try {
    const saved = await retryLocal(() => getCloudConversation(token, job.conversationId!))
    if (
      saved.externalId !== (job.externalKey ?? job.sessionId) ||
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

    const externalKey = job.externalKey ?? job.sessionId
    if (job.account && !useImportJobStore.getState().scope?.endsWith(':' + job.account))
      throw new Error('账号已切换，任务已停止')
    if (!job.conversationId || job.account) {
      let avatarUrl = job.avatarUrl
      if (!avatarUrl && !job.account) {
        // 从本机或旧任务恢复的批次不带头像；复用本机助手已有的会话头像映射补全。
        try {
          const sessions = await listWechatSessions(token)
          avatarUrl = sessions.find((item) => item.username === job.sessionId)?.avatarUrl ?? null
        } catch {
          // 助手不可用时保持无头像，稍后由联系人头像补全统一处理。
        }
      }
      const contactId = await upsertContact(token, {
        externalId: externalKey,
        displayName: job.displayName,
        avatarUrl,
        remark: job.remark,
        metadata: job.account
          ? {
              accountWxid: job.account,
              ...(job.remarkCleared
                ? { sourceRemark: null }
                : job.remark
                  ? { sourceRemark: job.remark }
                  : {}),
            }
          : undefined,
      })
      const conversationId = await upsertConversation(
        token,
        {
          externalId: externalKey,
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
    if (!conversationId) throw new Error('本机会话创建失败')

    let { offset, total, read, saved, duplicates, batches } = job

    let partial = !!job.partial
    let snapshot = job.snapshot
    // Within one verified snapshot seek to the boundary second, keeping the
    // number of rows already processed there (timestamps are not unique).
    let start = job.range.start
    let boundaryOffset = offset
    let restarted = false
    for (;;) {
      // 只在本批消息成功写入本机后检查，避免出现「已读未存」的中间态。
      if (applyControlIntent()) return currentJob(jobId)
      const page = await retryLocal(
        () =>
          fetchWechatMessages(token, {
            wxid: job.account,
            session: job.sessionId,
            start,
            end: job.range.end,
            limit: BATCH_SIZE,
            offset: boundaryOffset,
          }),
        undefined,
        retryLog('wechat-import', 'wechat-read'),
      )
      // 每批响应都带该会话符合筛选条件的消息总数，用它作为本次任务的总量基准。
      if (page.isGroup !== (job.kind === 'group'))
        throw new Error('微信返回的会话类型与导入任务不一致，本批未保存。')
      if (
        job.account &&
        (page.wxid !== job.account ||
          !useImportJobStore.getState().scope?.endsWith(':' + job.account))
      )
        throw new Error('微信账号变化，已停止写入')
      if (page.snapshot && offset > 0 && snapshot !== page.snapshot) {
        if (restarted) {
          patch({
            status: 'incomplete',
            finishedAt: Date.now(),
            lastError: '快照连续变化，请稍后重新核对该范围。已保存消息会自动去重。',
          })
          return currentJob(jobId)
        }
        // 快照变化后从范围起点自动核对一次；已保存消息由本机数据库去重。
        restarted = true
        start = job.range.start
        boundaryOffset = 0
        offset = 0
        total = 0
        read = 0
        saved = 0
        duplicates = 0
        batches = 0
        partial = !!job.partial
        snapshot = page.snapshot
        patch({
          offset: 0,
          total: 0,
          read: 0,
          saved: 0,
          duplicates: 0,
          failed: 0,
          batches: 0,
          snapshot: page.snapshot,
          partial,
          lastError: null,
        })
        continue
      }
      snapshot = page.snapshot
      partial ||= !!page.partial
      total = page.total + offset - boundaryOffset
      const scanned = page.scanned ?? page.items.length
      if (
        !Number.isSafeInteger(scanned) ||
        scanned < page.items.length ||
        !Number.isSafeInteger(total) ||
        total < offset + scanned
      )
        throw new Error('微信分页数量异常，本批进度未推进。')
      if (!scanned) {
        partial ||= offset !== total
        patch({ total, partial, snapshot })
        break
      }
      partial ||= scanned !== page.items.length

      const messages = page.items.map((item) => {
        const normalized = toNormalizedMessage(item, page.displayName || job.displayName)
        return {
          ...normalized,
          metadata: { ...normalized.metadata, sessionId: externalKey, accountWxid: job.account },
        }
      })
      // 本批立即保存；保存失败会抛出，offset 不前进，下次从这一批重试。
      const result = await uploadMessages(
        token,
        conversationId,
        messages,
        retryLog('wechat-import', 'wechat-save'),
      )
      if (result.imported + result.duplicates !== messages.length)
        throw new Error('本批消息未全部确认，请继续导入。')
      offset += scanned
      const last = page.items.at(-1)
      if (snapshot && !partial && last && scanned === page.items.length) {
        const tied = page.items.filter((m) => m.timestamp === last.timestamp).length
        if (tied === scanned && boundaryOffset > 0 && start !== last.timestamp) {
          // A resumed offset may fall in the middle of a second.
          boundaryOffset += scanned
        } else {
          boundaryOffset = start === last.timestamp ? boundaryOffset + tied : tied
          start = last.timestamp
        }
      } else boundaryOffset += scanned
      read += messages.length
      saved += result.imported
      duplicates += result.duplicates
      batches += 1
      patch({
        offset,
        total,
        read,
        saved,
        duplicates,
        batches,
        snapshot,
        partial,
        failed: partial ? Math.max(0, offset - read) : 0,
      })

      if (offset >= total) break
    }

    // 最后一批之后也尊重暂停/停止请求，避免用户看到「已完成」。
    if (applyControlIntent()) return currentJob(jobId)

    const latest = currentJob(jobId)
    let cloudTotal: number | null = null
    let cloudError: string | null = null
    try {
      const cloud = await retryLocal(() => listCloudMessages(token, { conversationId, limit: 1 }))
      cloudTotal = cloud.total
    } catch (error) {
      cloudError = messageOf(error)
    }

    if (applyControlIntent()) return currentJob(jobId)
    const sent = latest.saved + latest.duplicates
    const countsMatch =
      latest.read === latest.total &&
      latest.read === sent &&
      (cloudTotal === null ? false : cloudTotal >= latest.read)
    const complete = !partial && countsMatch

    patch({
      cloudTotal,
      partial,
      failed: complete ? 0 : latest.failed,
      status: complete ? 'completed' : 'incomplete',
      finishedAt: Date.now(),
      lastError: partial
        ? (latest.read !== latest.total ? '数量核对不一致。' : '') +
          '部分分片或消息不可用，已保留可读记录。请刷新会话并重新导入该范围。'
        : complete
          ? null
          : cloudError
            ? `已读取 ${latest.read} 条，但本机数量核对失败：${cloudError}`
            : `数量核对不一致：实际总数 ${latest.total} / 已读取 ${latest.read} / 已保存 ${latest.saved} / 重复跳过 ${latest.duplicates} / 本机 ${cloudTotal ?? '未知'}`,
    })
    return currentJob(jobId)
  } catch (error) {
    if (!useImportJobStore.getState().jobs.some((item) => item.id === jobId)) throw error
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
