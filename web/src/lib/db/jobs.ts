import { openDatabase } from '@/lib/db'
import type { JobRow, JobStatus, JobType } from '@/lib/db/schema'
import { randomId } from '@/lib/vault/crypto'

/** 可恢复任务记录：进度、检查点、失败原因都只存元数据，不含聊天内容。 */
export async function createJob(
  type: JobType,
  options: { contactId?: string; total?: number | null; phase?: string } = {},
): Promise<JobRow> {
  const db = await openDatabase()
  const now = Date.now()
  const row: JobRow = {
    id: randomId(),
    type,
    status: 'running',
    contactId: options.contactId,
    progress: { current: 0, total: options.total ?? null, phase: options.phase ?? 'pending' },
    createdAt: now,
    updatedAt: now,
  }
  await db.jobs.add(row)
  return row
}

export async function updateJob(
  jobId: string,
  patch: Partial<Pick<JobRow, 'status' | 'progress' | 'checkpoint' | 'errorCode'>>,
): Promise<void> {
  const db = await openDatabase()
  await db.jobs.update(jobId, { ...patch, updatedAt: Date.now() })
}

export async function finishJob(
  jobId: string,
  status: Extract<JobStatus, 'done' | 'failed' | 'cancelled'>,
  patch: Partial<Pick<JobRow, 'errorCode' | 'checkpoint'>> = {},
): Promise<void> {
  await updateJob(jobId, { status, ...patch })
}

export async function listJobs(): Promise<JobRow[]> {
  const db = await openDatabase()
  return db.jobs.orderBy('updatedAt').reverse().toArray()
}
