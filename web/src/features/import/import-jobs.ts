import { create } from 'zustand'

import { fetchCloudImportJobs, pushImportJob } from '@/features/import/import-jobs-cloud'

/**
 * 全量导入任务记录。
 *
 * 进度不放在 React 组件状态里：每一批保存成功后立即写入本机存储，
 * 刷新页面、切换页面或中途断开后都能从最后一个成功保存的位置继续。
 * 记录按「Relation 用户 + 微信账号」隔离，不同账号的数据不会混用。
 */

export type ImportJobStatus =
  | 'running'
  | 'pausing'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'failed'
  | 'completed'
  /** 已结束但数量核对不一致（读取/保存/云端数量对不上）。 */
  | 'incomplete'

export interface ImportJob {
  id: string
  account?: string
  externalKey?: string
  partial?: boolean
  snapshot?: string
  remarkCleared?: boolean
  remark?: string | null
  sessionId: string
  displayName: string
  kind: 'friend' | 'group'
  avatarUrl: string | null
  range: { start?: number; end?: number }
  /** 引擎报告的该会话符合筛选条件的消息总数（每批读取时刷新）。 */
  total: number
  /** 已读取并保存成功的位置，下一批从这个 offset 继续。 */
  offset: number
  read: number
  saved: number
  duplicates: number
  failed: number
  batches: number
  contactId: string | null
  conversationId: string | null
  /** 导入结束后云端该会话的消息总数，用于完整性核对。 */
  cloudTotal: number | null
  status: ImportJobStatus
  lastError: string | null
  startedAt: number
  updatedAt: number
  finishedAt: number | null
  /** 云端确认写入成功的时间；null 表示尚未同步。 */
  syncedAt?: number | null
  /** 最近一次云端同步失败原因；不等于数据丢失，本机记录仍保留。 */
  syncError?: string | null
}

const STORAGE_PREFIX = 'relation.import.jobs.v1'
const MAX_JOBS = 100

/** 本标签页内正在执行的任务，用于区分「真的在跑」和「被刷新打断」。 */
const activeJobs = new Set<string>()

type ImportIntent = 'pause' | 'stop'

/**
 * 暂停/停止意图。只在本标签页内有效：
 * 运行循环在每批成功写入后读取一次，到达安全边界才真正停下。
 */
const importIntents = new Map<string, ImportIntent>()

export function requestImportPause(id: string): void {
  importIntents.set(id, 'pause')
}

export function requestImportStop(id: string): void {
  importIntents.set(id, 'stop')
}

/** 读取并清除一次意图，避免恢复后立刻再次暂停。 */
export function consumeImportIntent(id: string): ImportIntent | null {
  const intent = importIntents.get(id) ?? null
  if (intent) importIntents.delete(id)
  return intent
}

export function clearImportIntent(id: string): void {
  importIntents.delete(id)
}

export function markJobActive(id: string, active: boolean): void {
  if (active) activeJobs.add(id)
  else activeJobs.delete(id)
}

export function isJobActive(id: string): boolean {
  return activeJobs.has(id)
}

function storageKey(scope: string): string {
  return `${STORAGE_PREFIX}:${scope}`
}

export function importJobId(sessionId: string, range: { start?: number; end?: number }): string {
  return `${sessionId}|${range.start ?? ''}|${range.end ?? ''}`
}

function isJob(value: unknown): value is ImportJob {
  if (!value || typeof value !== 'object') return false
  const job = value as Partial<ImportJob>
  return (
    typeof job.id === 'string' &&
    typeof job.sessionId === 'string' &&
    typeof job.displayName === 'string' &&
    (job.kind === 'friend' || job.kind === 'group') &&
    typeof job.total === 'number' &&
    typeof job.offset === 'number' &&
    typeof job.read === 'number' &&
    typeof job.saved === 'number' &&
    typeof job.duplicates === 'number' &&
    typeof job.failed === 'number' &&
    typeof job.batches === 'number' &&
    typeof job.status === 'string'
  )
}

function normalize(job: ImportJob): ImportJob {
  return {
    ...job,
    avatarUrl: job.avatarUrl ?? null,
    range: job.range ?? {},
    contactId: job.contactId ?? null,
    conversationId: job.conversationId ?? null,
    cloudTotal: job.cloudTotal ?? null,
    lastError: job.lastError ?? null,
    startedAt: job.startedAt ?? job.updatedAt ?? Date.now(),
    updatedAt: job.updatedAt ?? Date.now(),
    finishedAt: job.finishedAt ?? null,
    syncedAt: job.syncedAt ?? null,
    syncError: job.syncError ?? null,
  }
}

function readJobs(scope: string): ImportJob[] {
  try {
    const raw = localStorage.getItem(storageKey(scope))
    if (!raw) return []
    const parsed = JSON.parse(raw) as { jobs?: unknown }
    if (!Array.isArray(parsed.jobs)) return []
    return parsed.jobs
      .filter(isJob)
      .map(normalize)
      .map((job) =>
        // 刷新后不会再有循环在跑：把残留的进行中状态标记为可继续/已停止。
        !activeJobs.has(job.id) && (job.status === 'running' || job.status === 'pausing')
          ? { ...job, status: 'paused' as const }
          : !activeJobs.has(job.id) && job.status === 'stopping'
            ? { ...job, status: 'stopped' as const }
            : job,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_JOBS)
  } catch {
    return []
  }
}

function writeJobs(scope: string, jobs: ImportJob[]): void {
  try {
    localStorage.setItem(storageKey(scope), JSON.stringify({ jobs: jobs.slice(0, MAX_JOBS) }))
  } catch {
    // 隐私模式下无法持久化：不影响当前页面内的导入，只影响刷新后恢复。
  }
}

interface ImportJobState {
  scope: string | null
  jobs: ImportJob[]
  load: (scope: string | null) => void
  save: (job: ImportJob) => void
  patch: (id: string, patch: Partial<ImportJob>) => void
  remove: (id: string) => void
}

function upsertLocal(jobs: ImportJob[], job: ImportJob): ImportJob[] {
  const index = jobs.findIndex((item) => item.id === job.id)
  if (index === -1) return [job, ...jobs].slice(0, MAX_JOBS)
  const next = jobs.slice()
  next[index] = job
  return next
}

export const useImportJobStore = create<ImportJobState>((set, get) => {
  /** 云端写入结果只更新同步标记，不触发再次上传。 */
  const applySyncResult = (id: string, ok: boolean): void => {
    const scope = get().scope
    if (!scope) return
    const jobs = get().jobs.map((job) =>
      job.id === id
        ? {
            ...job,
            syncedAt: ok ? Date.now() : job.syncedAt,
            syncError: ok ? null : '云端同步失败，记录已保存在本机，将自动重试',
          }
        : job,
    )
    writeJobs(scope, jobs)
    set({ jobs })
  }

  const pending = new Map<string, Promise<void>>()
  const syncJob = (job: ImportJob): void => {
    // 测试环境不发起网络请求，避免影响本地任务断言。
    if (import.meta.env.MODE === 'test') return
    const scope = get().scope
    const key = JSON.stringify([scope, job.id])
    const current = () => get().scope === scope && get().jobs.some((j) => j === job)
    const write = (pending.get(key) ?? Promise.resolve())
      .then(async () => {
        if (!current()) return
        const ok = await pushImportJob(job).catch(() => false)
        if (current()) applySyncResult(job.id, ok)
      })
      .finally(() => {
        if (pending.get(key) === write) pending.delete(key)
      })
    pending.set(key, write)
  }

  /** 从云端拉取批次记录并与本机合并；正在运行的本地任务不被旧记录覆盖。 */
  const hydrateFromCloud = async (targetScope: string): Promise<void> => {
    const remote = await fetchCloudImportJobs()
    if (!remote) return
    if (get().scope !== targetScope) return
    const merged = new Map(get().jobs.map((job) => [job.id, job]))
    for (const record of remote) {
      const item: ImportJob = ['running', 'pausing', 'stopping'].includes(record.status)
        ? { ...record, status: record.status === 'stopping' ? 'stopped' : 'paused' }
        : record
      if (!item.account || !targetScope.endsWith(':' + item.account)) continue
      const local = merged.get(item.id)
      if (!local) {
        merged.set(item.id, item)
        continue
      }
      if (isJobActive(local.id)) continue
      if (item.updatedAt > local.updatedAt)
        merged.set(item.id, {
          ...item,
          externalKey: local.externalKey ?? item.externalKey,
          avatarUrl: local.avatarUrl,
          remark: local.remark,
          snapshot: local.snapshot,
          partial: local.partial,
        })
    }
    const jobs = [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_JOBS)
    writeJobs(targetScope, jobs)
    set({ jobs })
    // 网络恢复或重新进入导入页时，自动重试尚未成功同步的任务。
    for (const job of jobs) {
      if (!job.syncedAt || job.syncError) syncJob(job)
    }
  }

  return {
    scope: null,
    jobs: [],

    load: (scope) => {
      if (!scope) {
        set({ scope: null, jobs: [] })
        return
      }
      if (get().scope !== scope || !get().jobs.some((j) => isJobActive(j.id)))
        set({ scope, jobs: readJobs(scope) })
      void hydrateFromCloud(scope)
    },

    save: (job) => {
      const scope = get().scope
      if (!scope) return
      const next = upsertLocal(get().jobs, {
        ...job,
        updatedAt: Date.now(),
        syncedAt: job.syncedAt ?? null,
        syncError: null,
      })
      writeJobs(scope, next)
      set({ jobs: next })
      syncJob(next.find((item) => item.id === job.id) ?? job)
    },

    patch: (id, patch) => {
      const scope = get().scope
      if (!scope) return
      const current = get().jobs.find((job) => job.id === id)
      if (!current) return
      const nextJob = {
        ...current,
        ...patch,
        updatedAt: Math.max(current.updatedAt + 1, Date.now()),
        syncedAt: null,
        syncError: null,
      }
      const next = upsertLocal(get().jobs, nextJob)
      writeJobs(scope, next)
      set({ jobs: next })
      syncJob(nextJob)
    },

    remove: (id) => {
      const scope = get().scope
      if (!scope) return
      const next = get().jobs.filter((job) => job.id !== id)
      writeJobs(scope, next)
      set({ jobs: next })
    },
  }
})

/** 仅测试使用：清理内存与本机缓存。 */
export function clearImportJobsForTests(): void {
  const scope = useImportJobStore.getState().scope
  if (scope) localStorage.removeItem(storageKey(scope))
  activeJobs.clear()
  importIntents.clear()
  useImportJobStore.setState({ scope: null, jobs: [] })
}
