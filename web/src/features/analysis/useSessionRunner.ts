import { beginTask, active, useTasks } from '@/features/tasks/tasks'
import { usePlatformStore } from '@/store/usePlatformStore'
import { useAuthStore } from '@/features/auth/store'
import { retryLocal } from '@/lib/retry'
import { contactAnalysisLink } from '@/constants/navigation'
import { normalizeFocusInput } from './focus'
import { useEffect, useEffectEvent, useState } from 'react'

import {
  analysisProfile,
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
import { getSession, updateSession, type AnalysisSession } from '@/features/analysis/sessions'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import type { ThinkingLevel } from '@/features/analysis/model-params'

export type RunnerAction = 'auto' | 'read' | 'report' | 'save'

/**
 * 统一的运行状态机：联系人详情与文件上传共用。
 * 自动流程会分段阅读并在每段成功后保存进度；失败不推进位置。
 */
type Options = {
  selected?: AnalysisSession | null
  contactId?: string
  range?: { start?: string; end?: string; conversationId?: string }
  token: string
  mediaMode?: string
  visionKey?: string | null
  thinkingLevel?: ThinkingLevel
  onSession: (session: AnalysisSession) => void
  onCompleted: (
    result: EngineResult,
    provider: ResolvedAnalysisProvider,
    action: RunnerAction,
  ) => void
  /** 启动前解析当前联系人的长期记忆摘要；失败不阻断分析。 */
  resolveMemoryContext?: (session: AnalysisSession) => Promise<string | null>
  /** 启动前解析图片描述素材；返回 null 表示本次按纯文本分析。 */
  resolveImageContext?: (session: AnalysisSession, signal?: AbortSignal) => Promise<string | null>
}
// The task owns the controller. A view subscribes by session, never by the last selected person.
async function execute(
  options: Options,
  initial: AnalysisSession,
  provider: ResolvedAnalysisProvider,
  action: RunnerAction,
  platform: 'wechat' | 'qq',
  resuming = false,
) {
  const { token, thinkingLevel, mediaMode, visionKey, resolveMemoryContext, resolveImageContext } =
    options
  if (useAuthStore.getState().token !== token) return
  const controller = new AbortController()
  let stopped = false
  let pausing = false
  let session = initial
  const path =
    initial.source === 'contact' && initial.contactId
      ? contactAnalysisLink(initial.contactId, {
          ...options.range,
          conversationId: initial.conversationId ?? undefined,
        }) +
        '&session=' +
        encodeURIComponent(initial.id)
      : '/analysis?mode=manage&session=' + encodeURIComponent(initial.id)
  const range = [
    options.range?.start ?? initial.rangeFirstAt,
    options.range?.end ?? initial.rangeLastAt,
  ]
  const progress = (s: AnalysisSession) =>
    (s.memory.length || s.status === 'completed' || s.status === 'saving' ? s.cursor : 0) +
    ' / ' +
    s.messageTotal +
    ' 条 · ' +
    s.memory.filter((m) => !m.skipped).length +
    ' 个已存批次'
  const task = beginTask(
    {
      key: 'analysis:' + initial.id,
      kind: '关系分析',
      name: initial.contactName || initial.title,
      platform,
      path,
      sessionId: initial.id,
      contactId: initial.contactId,
      stage: '准备分析',
      session: initial,
      range: range.some(Boolean)
        ? range.map((v) => (v ? new Date(v).toLocaleString('zh-CN') : '不限')).join(' 至 ')
        : '全部时间',
      model:
        provider.config.providerId +
        ' · ' +
        provider.model +
        (thinkingLevel ? ' · ' + thinkingLevel : ''),
      progress: progress(session),
      stop: () => {
        stopped = true
        task?.patch({ control: 'stopping' })
        controller.abort()
      },
    },
    resuming,
  )
  if (!task) return
  function onSession(next: AnalysisSession) {
    session = next
    task?.patch({ session: next, progress: progress(next) })
    if (pausing && next.status === 'reading') controller.abort()
  }
  function setPhase(phase: EnginePhase) {
    const stage =
      phase.kind === 'reading'
        ? `分段阅读 ${phase.done + 1}/${phase.total}`
        : phase.kind === 'report'
          ? phase.step === 'merge'
            ? '整合阶段记忆'
            : '生成关系报告'
          : phase.kind === 'saving'
            ? '保存报告'
            : '核对消息范围'
    task?.patch({
      phase,
      stage,
      pause:
        phase.kind === 'reading'
          ? () => {
              pausing = true
              task?.patch({ control: 'pausing', pause: undefined })
            }
          : undefined,
      ...(phase.kind === 'saving' ? { stop: undefined } : {}),
    })
  }
  function complete(result: EngineResult) {
    task?.finish('completed', {
      stage: '报告已保存',
      path: '/analysis?report=' + encodeURIComponent(result.reportId),
      detail: '关系报告已生成',
      progress: session.messageTotal + ' 条',
    })
    if (!controller.signal.aborted && useAuthStore.getState().token === token)
      options.onCompleted(result, provider, action)
  }
  try {
    await task.wait(controller.signal)
    if (resuming) {
      const latest = await retryLocal(() => getSession(token, initial.id), controller.signal)
      if (
        latest.id !== initial.id ||
        latest.contactId !== initial.contactId ||
        latest.fingerprint !== initial.fingerprint
      )
        throw new Error('任务来源变化，请重新选择分析范围。')
      onSession(latest)
    }
    if (!session.contactInput && session.fingerprint.startsWith('contact:v2:')) {
      session = await getSession(token, session.id)
      onSession(session)
    }
    if (session.status === 'completed') {
      task.finish('completed', {
        stage: '已保存',
        path: session.reportId ? '/analysis?report=' + encodeURIComponent(session.reportId) : path,
      })
      return
    }
    // 恢复保存无需解析长期记忆或触发图片模型，即使入口仍传入 auto。
    if (session.status === 'saving') action = 'save'
    if (action !== 'save') {
      const settings = [
        provider.config.providerId,
        provider.model,
        thinkingLevel,
        normalizeFocusInput(session.focus ?? { text: '', presets: [] }),
      ]
      const expected = session.contactInput?.profile
      const fileKey = session.fingerprint.startsWith('file:v3:')
        ? session.fingerprint.split(':')[2]
        : null
      if (
        (expected &&
          expected !==
            (await analysisProfile([
              ...settings,
              mediaMode,
              mediaMode === 'media' ? visionKey : null,
            ]))) ||
        (fileKey && fileKey !== (await analysisProfile(settings))) ||
        (session.memory.length &&
          (session.model !== provider.model || session.provider !== provider.config.providerId))
      ) {
        throw new Error('请恢复任务原来的模型、思考档位和图片设置后继续，或使用新配置创建任务。')
      }
    }
    // 长期记忆只读取当前联系人；失败时按无记忆继续，绝不阻断分析。
    const memoryContext =
      action === 'save' ? null : ((await resolveMemoryContext?.(session).catch(() => null)) ?? null)
    // 图片描述属于可选的独立视觉链路：失败时退回纯文本，不阻断分析。
    controller.signal.throwIfAborted()
    const imageContext =
      action === 'save'
        ? null
        : ((await resolveImageContext?.(session, controller.signal).catch(() => null)) ?? null)
    controller.signal.throwIfAborted()
    if (action === 'read') {
      await readSession({
        token,
        session,
        provider,
        thinkingLevel,
        memoryContext,
        imageContext,
        signal: controller.signal,
        onPhase: setPhase,
        onSession,
      })
      task.finish('completed', { stage: '分段阅读已保存', detail: '可继续生成报告。' })
    } else if (action === 'report') {
      const result = await writeSessionReport({
        token,
        session,
        provider,
        thinkingLevel,
        memoryContext,
        imageContext,
        signal: controller.signal,
        onPhase: setPhase,
        onSession,
      })
      complete(result)
    } else if (action === 'save') {
      // 只恢复保存：不调用模型，不会产生新的 token 费用。
      const result = await saveSessionReport({
        token,
        session,
        signal: controller.signal,
        onPhase: setPhase,
        onSession,
      })
      complete(result)
    } else {
      const result = await runAnalysisSession({
        token,
        session,
        provider,
        thinkingLevel,
        memoryContext,
        imageContext,
        signal: controller.signal,
        onPhase: setPhase,
        onSession,
      })
      complete(result)
    }
  } catch (cause) {
    const cancelled =
      controller.signal.aborted ||
      (cause instanceof Error && cause.name === 'AbortError') ||
      (cause instanceof AnalysisFailure && cause.kind === 'cancelled')
    if (cancelled && session.status !== 'completed' && session.status !== 'saving') {
      try {
        onSession(
          await updateSession(token, initial.id, {
            status: stopped ? 'stopped' : 'paused',
            lastError: null,
          }),
        )
      } catch {
        /* the committed cursor remains authoritative */
      }
    }
    const error: AnalysisFailureView | undefined = cancelled
      ? undefined
      : (describeAnalysisFailure(cause) ?? {
          stage: '分析',
          kind: 'http',
          title: '分析失败',
          detail: cause instanceof Error ? cause.message : '未知错误',
          snippet: '',
          recoverable: false,
          diagnostics: null,
        })
    const summary = {
      ...initial,
      messages: undefined,
      reportDraft: undefined,
      contactInput: undefined,
      memory: [],
      requests: [],
    }
    task.finish(
      cancelled ? (stopped ? 'cancelled' : 'paused') : 'failed',
      {
        stage: cancelled ? '已中断' : (error?.title ?? '分析失败'),
        detail: cancelled
          ? '可从已保存进度继续'
          : session.status === 'saving'
            ? '报告待保存，继续时优先恢复草稿'
            : error?.detail,
        error,
        resume: stopped
          ? undefined
          : () => {
              void execute(
                { ...options, selected: undefined },
                summary,
                provider,
                action,
                platform,
                true,
              )
            },
      },
      cause,
    )
  }
}

export function useSessionRunner(options: Options) {
  const selected = options.selected
  const task = useTasks(
    (s) =>
      s.items.find(
        (t) =>
          t.kind === '关系分析' &&
          !!options.contactId &&
          t.contactId === options.contactId &&
          active(t),
      ) ?? s.items.find((t) => t.kind === '关系分析' && t.sessionId === selected?.id && !!selected),
  )
  const sessionId = task?.sessionId
  const [ignored, setIgnored] = useState('')
  const sync = useEffectEvent((session: AnalysisSession) => options.onSession(session))
  useEffect(() => {
    if (!sessionId || !options.token) return
    const item = useTasks.getState().items.find((t) => t.sessionId === sessionId)
    if (item?.session) sync(item.session)
    return useTasks.subscribe((state, prev) => {
      const next = state.items.find((t) => t.sessionId === sessionId)
      const before = prev.items.find((t) => t.sessionId === sessionId)
      if (next?.session && next.session !== before?.session) sync(next.session)
      if (next && before && active(before) && !active(next) && before.session) sync(before.session)
    })
  }, [sessionId, options.token])
  const run = (
    session: AnalysisSession,
    provider: ResolvedAnalysisProvider,
    action: RunnerAction,
  ) => execute(options, session, provider, action, usePlatformStore.getState().platform)
  const stop = (session?: AnalysisSession) => {
    if (task && active(task)) {
      task.stop?.()
      return
    }
    if (session && session.status !== 'completed' && session.status !== 'saving')
      void updateSession(options.token, session.id, { status: 'stopped', lastError: null })
        .then(options.onSession)
        .catch(() => undefined)
  }
  return {
    phase: task?.phase ?? null,
    error: task?.id !== ignored ? (task?.error ?? null) : null,
    running: !!task && active(task),
    control: task?.control ?? null,
    run,
    pause: () => task?.pause?.(),
    canStop: !!task?.stop,
    stop,
    cancel: stop,
    clearError: () => setIgnored(task?.id ?? ''),
  }
}
