import { apiRequest } from '@/lib/api-client'
import { currentToken } from '@/features/auth/store'
import type { ImportJob } from '@/features/import/import-jobs'

/**
 * 导入批次的云端同步。
 * 消息本身写入 PostgreSQL；这里同步任务进度与结果，跨设备可见。
 * 失败时返回 false，本机任务保留并可重试，绝不把失败标记为已同步。
 */

interface CloudImportBatch {
  id: string
  jobKey: string
  sessionId: string
  displayName: string
  kind: 'friend' | 'group'
  range: { start?: number; end?: number }
  total: number
  offset: number
  read: number
  saved: number
  duplicates: number
  failed: number
  batches: number
  contactId: string | null
  conversationId: string | null
  cloudTotal: number | null
  status: ImportJob['status']
  lastError: string | null
  startedAt: string | null
  finishedAt: string | null
  updatedAt: string
}

function toImportJob(row: CloudImportBatch): ImportJob {
  const updatedAt = Date.parse(row.updatedAt)
  const startedAt = row.startedAt ? Date.parse(row.startedAt) : updatedAt
  const finishedAt = row.finishedAt ? Date.parse(row.finishedAt) : null
  return {
    id: row.jobKey,
    account: /^wx:([^:]+):/.exec(row.jobKey)?.[1],
    externalKey: row.jobKey.split('|')[0],
    sessionId: row.sessionId,
    displayName: row.displayName,
    kind: row.kind,
    avatarUrl: null,
    range: row.range ?? {},
    total: row.total,
    offset: row.offset,
    read: row.read,
    saved: row.saved,
    duplicates: row.duplicates,
    failed: row.failed,
    batches: row.batches,
    contactId: row.contactId,
    conversationId: row.conversationId,
    cloudTotal: row.cloudTotal,
    status:
      row.status === 'pausing' ? 'paused' : row.status === 'stopping' ? 'stopped' : row.status,
    lastError: row.lastError,
    startedAt: Number.isNaN(startedAt) ? Date.now() : startedAt,
    updatedAt: Number.isNaN(updatedAt) ? Date.now() : updatedAt,
    finishedAt: finishedAt && !Number.isNaN(finishedAt) ? finishedAt : null,
    syncedAt: Number.isNaN(updatedAt) ? Date.now() : updatedAt,
    syncError: null,
  }
}

export async function pushImportJob(job: ImportJob): Promise<boolean> {
  if (import.meta.env.MODE === 'test') return false
  const token = currentToken()
  if (!token) return false
  try {
    await apiRequest('/api/v1/import-batches', {
      method: 'PUT',
      token,
      body: {
        jobKey: job.id,
        sessionId: job.sessionId,
        displayName: job.displayName,
        kind: job.kind,
        range: job.range,
        total: job.total,
        offset: job.offset,
        read: job.read,
        saved: job.saved,
        duplicates: job.duplicates,
        failed: job.failed,
        batches: job.batches,
        contactId: job.contactId,
        conversationId: job.conversationId,
        cloudTotal: job.cloudTotal,
        status: job.status,
        lastError: job.lastError,
        startedAt: new Date(job.startedAt).toISOString(),
        finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
      },
    })
    return true
  } catch {
    return false
  }
}

export async function fetchCloudImportJobs(): Promise<ImportJob[] | null> {
  if (import.meta.env.MODE === 'test') return null
  const token = currentToken()
  if (!token) return null
  try {
    const data = await apiRequest<{ items: CloudImportBatch[] }>('/api/v1/import-batches', {
      token,
    })
    return data.items.map(toImportJob)
  } catch {
    return null
  }
}
