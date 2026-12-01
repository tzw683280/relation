import { useCallback, useRef, useState } from 'react'

import {
  AnalysisFailure,
  describeAnalysisFailure,
  type AnalysisFailureView,
} from '@/features/analysis/cloud-analysis'
import {
  readSession,
  runAnalysisSession,
  saveSessionReport,
  writeSessionReport,
  type EnginePhase,
  type EngineResult,
} from '@/features/analysis/engine'
import { updateSession, type AnalysisSession } from '@/features/analysis/sessions'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import type { ThinkingLevel } from '@/features/analysis/model-params'

export type RunnerAction = 'auto' | 'read' | 'report' | 'save'

/**
 * 统一的运行状态机：联系人详情与文件上传共用。
 * 自动流程会分段阅读并在每段成功后保存进度；失败不推进位置。
 */
export function useSessionRunner(options: {
  token: string
  thinkingLevel?: ThinkingLevel
  onSession: (session: AnalysisSession) => void
  onCompleted: (result: EngineResult) => void
}) {
  const [phase, setPhase] = useState<EnginePhase | null>(null)
  const [error, setError] = useState<AnalysisFailureView | null>(null)
  const [running, setRunning] = useState(false)
  const [control, setControl] = useState<'pausing' | 'stopping' | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const intentRef = useRef<'pause' | 'stop' | null>(null)
  const sessionRef = useRef<AnalysisSession | null>(null)
  const { token, thinkingLevel, onSession, onCompleted } = options

  const run = useCallback(
    async (session: AnalysisSession, provider: ResolvedAnalysisProvider, action: RunnerAction) => {
      // 同一时刻只允许一个任务：避免重复点击导致重复请求与重复扣费。
      if (abortRef.current) return
      const controller = new AbortController()
      abortRef.current = controller
      sessionRef.current = session
      intentRef.current = null
      setRunning(true)
      setControl(null)
      setError(null)
      setPhase(null)
      try {
        if (action === 'read') {
          await readSession({
            token,
            session,
            provider,
            thinkingLevel,
            signal: controller.signal,
            onPhase: setPhase,
            onSession,
          })
        } else if (action === 'report') {
          const result = await writeSessionReport({
            token,
            session,
            provider,
            thinkingLevel,
            signal: controller.signal,
            onPhase: setPhase,
            onSession,
          })
          onCompleted(result)
        } else if (action === 'save') {
          // 只恢复保存：不调用模型，不会产生新的 token 费用。
          const result = await saveSessionReport({
            token,
            session,
            signal: controller.signal,
            onPhase: setPhase,
            onSession,
          })
          onCompleted(result)
        } else {
          const result = await runAnalysisSession({
            token,
            session,
            provider,
            thinkingLevel,
            signal: controller.signal,
            onPhase: setPhase,
            onSession,
          })
          onCompleted(result)
        }
      } catch (cause) {
        const aborted =
          (cause instanceof DOMException && cause.name === 'AbortError') ||
          (cause instanceof Error && cause.name === 'AbortError')
        const cancelled =
          aborted || (cause instanceof AnalysisFailure && cause.kind === 'cancelled')
        if (cancelled) {
          // 引擎在批次边界取消时会保存 paused；如果取消发生在读取消息/加载阶段，
          // 这里补写一次状态，确保暂停或停止在刷新后仍可恢复。
          try {
            const status = intentRef.current === 'stop' ? 'stopped' : 'paused'
            const updated = await updateSession(token, session.id, {
              status,
              lastError: null,
            })
            onSession(updated)
          } catch {
            // 状态落库失败不掩盖本地已经停止的事实。
          }
        }
        if (!cancelled) {
          setError(
            describeAnalysisFailure(cause) ?? {
              stage: '分析',
              kind: 'http',
              title: '分析失败',
              detail: cause instanceof Error ? cause.message : '未知错误',
              snippet: '',
              recoverable: false,
              diagnostics: null,
            },
          )
        }
      } finally {
        setRunning(false)
        setPhase(null)
        setControl(null)
        abortRef.current = null
        intentRef.current = null
      }
    },
    [token, thinkingLevel, onSession, onCompleted],
  )

  const pause = useCallback(() => {
    if (!abortRef.current) return
    intentRef.current = 'pause'
    setControl('pausing')
    abortRef.current.abort()
  }, [])

  const stop = useCallback(
    (session?: AnalysisSession) => {
      if (abortRef.current) {
        intentRef.current = 'stop'
        setControl('stopping')
        abortRef.current.abort()
        return
      }
      // 已暂停时再次停止：只把持久化状态改为 stopped，不丢弃已完成进度。
      const current = session ?? sessionRef.current
      if (!current) return
      setControl('stopping')
      void updateSession(token, current.id, { status: 'stopped', lastError: null })
        .then((updated) => onSession(updated))
        .catch(() => undefined)
        .finally(() => setControl(null))
    },
    [token, onSession],
  )

  /** 兼容旧调用：取消等同于停止，但保留已完成批次。 */
  const cancel = stop

  const clearError = useCallback(() => setError(null), [])

  return { phase, error, running, control, run, pause, stop, cancel, clearError }
}
