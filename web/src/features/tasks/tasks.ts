import { create } from 'zustand'
import { AppError } from '@/lib/errors'
import type { EnginePhase } from '@/features/analysis/engine'
import type { AnalysisSession } from '@/features/analysis/sessions'
import type { AnalysisFailureView } from '@/features/analysis/cloud-analysis'

export type TaskKind =
  | '微信导入'
  | 'QQ 导入'
  | '文件导入'
  | '聊天记录导出'
  | '关系报告导出'
  | '关系分析'
  | '关系档案'
  | '报告整合'
type End = 'completed' | 'partial' | 'failed' | 'cancelled' | 'paused'
export type TaskStatus = End | 'running' | 'waiting' | 'resuming'
export const statusText: Record<TaskStatus, string> = {
  waiting: '等待中',
  running: '执行中',
  resuming: '正在恢复',
  completed: '已完成',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已取消',
  paused: '已暂停',
}
type TaskInfo = {
  key: string
  kind: TaskKind
  name?: string
  model?: string
  range?: string
  path: string
  platform?: 'wechat' | 'qq'
  stage: string
  detail?: string
  progress?: string
  sessionId?: string
  contactId?: string | null
  phase?: EnginePhase
  session?: AnalysisSession
  error?: AnalysisFailureView
  control?: 'pausing' | 'stopping' | null
  stop?: () => void
  pause?: () => void
  resume?: () => void
  openFile?: () => Promise<void>
  openFolder?: () => Promise<void>
}
export type Task = TaskInfo & { id: string; status: TaskStatus; started: number }
export const active = (t: Task) => ['running', 'waiting', 'resuming'].includes(t.status)
export const useTasks = create<{ items: Task[]; notice?: Task }>(() => ({ items: [] }))
export const clearFinished = () =>
  useTasks.setState((s) => ({
    items: s.items.filter(
      (t) => active(t) || t.status === 'paused' || t.status === 'failed' || t.status === 'partial',
    ),
  }))
export const findTask = (key: string) =>
  useTasks.getState().items.find((t) => t.key === key && active(t))

// Persist only a fixed diagnostic vocabulary, never the title, request, response, key or path.
const logKey = 'relation.task.diagnostics.v1'
export function logTask(
  t: Pick<Task, 'id' | 'kind' | 'started'>,
  stage: string,
  reason: string,
  status?: number,
  retries = 0,
) {
  try {
    const now = Date.now()
    const rows: unknown = JSON.parse(localStorage.getItem(logKey) ?? '[]')
    const recent: unknown[] = Array.isArray(rows)
      ? rows
          .filter(
            (r: unknown) =>
              typeof r === 'object' &&
              r &&
              'time' in r &&
              typeof r.time === 'number' &&
              now - r.time < 7 * 86400000,
          )
          .slice(-149)
      : []
    recent.push({
      time: now,
      id: t.id,
      kind: t.kind,
      stage,
      reason,
      status,
      durationMs: now - t.started,
      retries,
    })
    localStorage.setItem(logKey, JSON.stringify(recent))
  } catch {
    /* Diagnostics cannot block a task. */
  }
}
export function diagnose(error: unknown) {
  const status = error instanceof AppError ? Number(error.context?.status) || undefined : undefined
  const category = error instanceof AppError ? error.context?.kind : undefined
  const reason =
    error instanceof AppError
      ? typeof category === 'string' && /^[a-z_]{1,32}$/.test(category)
        ? category
        : error.code
      : error instanceof DOMException
        ? error.name
        : error instanceof TypeError
          ? 'network-or-type'
          : 'operation'
  return { status, reason }
}
const owners = new WeakMap<AbortSignal, string>()
export function signalTask(signal?: AbortSignal) {
  const id = signal && owners.get(signal)
  return id ? useTasks.getState().items.find((t) => t.id === id && active(t)) : undefined
}
export function retryLog(key: string | AbortSignal, stage: string) {
  return (n: number, cause: unknown) => {
    const task = typeof key === 'string' ? findTask(key) : signalTask(key)
    const { reason, status } = diagnose(cause)
    if (task) logTask(task, stage, reason, status, n)
  }
}
const modelKinds: TaskKind[] = ['关系分析', '关系档案', '报告整合']
let tail = Promise.resolve()
export function beginTask(info: TaskInfo, resuming = false) {
  if (findTask(info.key)) return null
  const id = crypto.randomUUID()
  const model = modelKinds.includes(info.kind)
  const previous = tail
  let release = () => {}
  if (model) {
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    tail = previous.then(() => done)
  }
  const item: Task = {
    ...info,
    id,
    status: model ? 'waiting' : resuming ? 'resuming' : 'running',
    started: Date.now(),
  }
  // A concurrency key can guard multiple independent exports/imports. Keep completed history.
  useTasks.setState((s) => ({
    items: [item, ...s.items.filter((t) => t.key !== info.key || (!info.sessionId && !resuming))],
  }))
  let ended = false
  function patch(changes: Partial<TaskInfo>, status?: TaskStatus) {
    if (ended) return
    useTasks.setState((s) => ({
      items: s.items.map((t) =>
        t.id === id ? { ...t, ...changes, status: status ?? t.status } : t,
      ),
    }))
  }
  function finish(status: End, changes: Partial<TaskInfo> = {}, cause?: unknown) {
    if (ended) return
    ended = true
    release()
    const t = useTasks.getState().items.find((t) => t.id === id)
    if (!t) return
    const result: Task = {
      ...t,
      status,
      stop: undefined,
      pause: undefined,
      session: undefined,
      phase: undefined,
      control: null,
      ...changes,
    }
    const diagnostic = diagnose(cause)
    logTask(item, t.phase?.kind ?? t.stage, cause ? diagnostic.reason : status, diagnostic.status)
    useTasks.setState((s) => ({
      notice: result,
      items: [result, ...s.items.filter((t) => t.id !== id)].filter((t, i) => active(t) || i < 30),
    }))
  }
  return {
    id,
    patch,
    finish,
    bind(signal: AbortSignal) {
      owners.set(signal, id)
    },
    async wait(signal?: AbortSignal) {
      signal?.throwIfAborted()
      if (signal) owners.set(signal, id)
      if (model && signal) {
        // Cancel a queued task immediately without letting its successor pass the running task.
        await new Promise<void>((resolve, reject) => {
          const cancel = () => reject(new DOMException('已取消', 'AbortError'))
          signal.addEventListener('abort', cancel, { once: true })
          void previous.then(() => {
            signal.removeEventListener('abort', cancel)
            resolve()
          })
        })
      } else if (model) await previous
      signal?.throwIfAborted()
      if (!useTasks.getState().items.some((t) => t.id === id))
        throw new DOMException('任务已结束', 'AbortError')
      patch({}, resuming ? 'resuming' : 'running')
    },
  }
}
export type TaskHandle = NonNullable<ReturnType<typeof beginTask>>
export function resetTasks() {
  const old = useTasks.getState().items
  useTasks.setState({ items: [], notice: undefined })
  for (const t of old) if (active(t)) t.stop?.()
}
