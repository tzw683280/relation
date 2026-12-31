import { afterEach, expect, it, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useSessionRunner } from '@/features/analysis/useSessionRunner'
import { runAnalysisSession, type EngineResult } from '@/features/analysis/engine'
import type { AnalysisSession } from '@/features/analysis/sessions'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import { active, beginTask, clearFinished, resetTasks, useTasks } from './tasks'

vi.mock('@/features/auth/store', () => ({ useAuthStore: { getState: () => ({ token: 'test' }) } }))
vi.mock('@/features/analysis/engine', () => ({ runAnalysisSession: vi.fn() }))
const base = { kind: '关系分析' as const, stage: '读取', path: '/analysis' }
afterEach(() => {
  resetTasks()
  vi.clearAllMocks()
})
it('serializes model tasks, rejects duplicates, and does not release successors on queued cancellation', async () => {
  const first = beginTask({ ...base, key: 'a' })!
  await first.wait()
  expect(beginTask({ ...base, key: 'a' })).toBeNull()
  const queued = beginTask({ ...base, key: 'b' })!
  const c = new AbortController()
  const waiting = queued.wait(c.signal)
  const third = beginTask({ ...base, key: 'c' })!
  const ready = third.wait()
  c.abort()
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  queued.finish('cancelled')
  expect(useTasks.getState().items.find((i) => i.id === third.id)?.status).toBe('waiting')
  first.finish('completed')
  await ready
  expect(
    useTasks
      .getState()
      .items.filter(active)
      .map((t) => t.key),
  ).toEqual(['c'])
  third.finish('completed')
})
it('notifies exactly once, preserves import history and does not log identifying text', () => {
  const task = beginTask({
    kind: 'QQ 导入',
    path: '/import',
    key: 'qq',
    name: 'private-name',
    stage: '读取',
  })!
  const notify = vi.fn()
  const unsub = useTasks.subscribe((s, p) => {
    if (s.notice !== p.notice) notify()
  })
  task.finish('failed', { detail: 'private-body' }, new Error('private-body'))
  task.finish('completed')
  task.patch({ stage: 'late' })
  expect(notify).toHaveBeenCalledOnce()
  const second = beginTask({ kind: 'QQ 导入', path: '/import', key: 'qq', stage: '核对' })!
  expect(useTasks.getState().items).toHaveLength(2)
  second.finish('completed')
  unsub()
  clearFinished()
  expect(useTasks.getState().items.map((i) => i.status)).toEqual(['failed'])
  const log = localStorage.getItem('relation.task.diagnostics.v1')!
  expect(log).toContain(task.id)
  expect(log).not.toContain('private-')
})
it('continues after the initiating view unmounts, attaches only to the original contact and finishes once', async () => {
  const session = {
    id: 's',
    source: 'contact',
    fingerprint: 'test',
    contactId: 'a',
    memory: [],
    cursor: 0,
    messageTotal: 3,
    status: 'pending',
  } as unknown as AnalysisSession
  const provider = { config: { providerId: 'kimi' }, model: 'kimi-k3' } as ResolvedAnalysisProvider
  let resolve!: (value: EngineResult) => void
  const pending = new Promise<EngineResult>((done) => {
    resolve = done
  })
  vi.mocked(runAnalysisSession).mockReturnValueOnce(pending)
  const completed = vi.fn()
  const view = (contactId: string) =>
    renderHook(() =>
      useSessionRunner({ token: 'test', contactId, onSession: vi.fn(), onCompleted: completed }),
    )
  const a = view('a')
  let done!: Promise<void>
  await act(async () => {
    done = a.result.current.run(session, provider, 'auto')
    await Promise.resolve()
  })
  a.unmount()
  expect(vi.mocked(runAnalysisSession).mock.calls[0]?.[0].signal?.aborted).toBe(false)
  const b = view('b')
  expect(b.result.current.running).toBe(false)
  const again = view('a')
  expect(again.result.current.running).toBe(true)
  await act(async () => {
    await again.result.current.run(session, provider, 'auto')
    resolve({ reportId: 'r' } as EngineResult)
    await done
  })
  expect(runAnalysisSession).toHaveBeenCalledOnce()
  expect(completed).toHaveBeenCalledOnce()
  expect(useTasks.getState().notice).toMatchObject({
    status: 'completed',
    path: '/analysis?report=r',
  })
  again.unmount()
  b.unmount()
})
