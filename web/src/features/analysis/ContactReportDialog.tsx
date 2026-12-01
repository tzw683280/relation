import { useCallback, useEffect, useMemo, useState } from 'react'

import { requireToken, useAuthStore } from '@/features/auth/store'
import type { CloudContactOverview } from '@/features/import/cloud'
import {
  toSourceMessage,
  type AnalysisSourceMessage,
  type CloudReportContent,
} from '@/features/analysis/cloud-analysis'
import { fetchAllContactMessages, loadSavedReport } from '@/features/analysis/engine'
import { planReading } from '@/features/analysis/capacity'
import { createSession, listSessions, type AnalysisSession } from '@/features/analysis/sessions'
import { CloudReportView } from '@/features/analysis/CloudReportView'
import {
  FailureNotice,
  ModelSelect,
  SessionStatusCard,
  ThinkingLevelSelect,
} from '@/features/analysis/AnalysisUi'
import { resolveSelection, useModelOptions } from '@/features/analysis/models'
import { useThinkingLevel } from '@/features/analysis/thinking-preference'
import { useSessionRunner, type RunnerAction } from '@/features/analysis/useSessionRunner'
import { messageSetFingerprint, sortByTime } from '@/features/analysis/transcript'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'
import { useToast } from '@/components/ui/Toast'

/**
 * 联系人详情里的「生成关系报告」。
 * 自动读取该联系人全部云端聊天记录，按模型上下文容量决定一次分析或分段阅读，
 * 进度保存在服务端，刷新后可以继续。
 */
export function ContactReportDialog({
  open,
  contact,
  onClose,
  onCompleted,
}: {
  open: boolean
  contact: CloudContactOverview | null
  onClose: () => void
  onCompleted?: () => void
}) {
  const toast = useToast()
  const user = useAuthStore((state) => state.user)
  const { options, selection, setSelection } = useModelOptions()
  const [thinkingLevel, setThinkingLevel] = useThinkingLevel(user?.id)
  const [messages, setMessages] = useState<AnalysisSourceMessage[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [session, setSession] = useState<AnalysisSession | null>(null)
  const [consent, setConsent] = useState(false)
  const [starting, setStarting] = useState(false)
  const [viewing, setViewing] = useState<CloudReportContent | null>(null)
  const [reportOpen, setReportOpen] = useState(false)

  const token = open ? safeToken() : ''

  const handleCompleted = useCallback(
    (result: { report: CloudReportContent }) => {
      onCompleted?.()
      // 用户已经关闭界面时不再强制弹出报告窗口；分析结果已在服务端保存。
      if (open) {
        setViewing(result.report)
        setReportOpen(true)
      } else {
        toast.show({ title: '关系报告已生成并保存，可重新打开查看', tone: 'success' })
      }
    },
    [onCompleted, open, toast],
  )

  const runner = useSessionRunner({
    token,
    thinkingLevel,
    onSession: (next) => setSession(next),
    onCompleted: handleCompleted,
  })

  // 打开时读取真实云端消息与已有会话；只读取，不调用模型。
  useEffect(() => {
    if (!open || !contact) return
    let active = true
    const accessToken = requireToken()
    const timer = window.setTimeout(() => {
      setMessages(null)
      setLoadError(null)
      setSession(null)
      setViewing(null)
      setConsent(false)
      Promise.all([
        fetchAllContactMessages(accessToken, contact.id),
        listSessions(accessToken, { contactId: contact.id, limit: 20 }),
      ])
        .then(([rows, sessions]) => {
          if (!active) return
          setMessages(sortByTime(rows.map(toSourceMessage)))
          // 优先恢复未完成任务；没有未完成任务时展示最近一次报告，便于直接回看。
          const unfinished = sessions.find((item) => item.status !== 'completed')
          setSession(unfinished ?? sessions[0] ?? null)
        })
        .catch((cause) => {
          if (active) setLoadError(cause instanceof Error ? cause.message : '读取聊天记录失败')
        })
    }, 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [open, contact])

  const fingerprint = useMemo(() => {
    if (!contact || !messages) return ''
    // 含消息内容、顺序与标准化规则版本：记录变化后旧进度不再被复用。
    return `contact:${contact.id}:${messageSetFingerprint(messages)}`
  }, [contact, messages])

  const plan = useMemo(() => {
    if (!messages || !selection) return null
    return planReading(messages, selection.model, { providerId: selection.providerId })
  }, [messages, selection])

  const charCount = useMemo(
    () => (messages ? messages.reduce((sum, message) => sum + message.text.length, 0) : 0),
    [messages],
  )

  const sessionFingerprintMatches = session?.fingerprint === fingerprint
  const busy = runner.running || starting

  async function runWith(target: AnalysisSession, action: RunnerAction) {
    const resolved = await resolveSelection(selection)
    if (!resolved) {
      toast.show({ title: '所选模型不可用，请先在模型管理中确认已保存 API Key 并选择受支持的模型', tone: 'warn' })
      return
    }
    await runner.run(target, resolved, action)
  }

  async function createAndRun(baseFingerprint: string, action: RunnerAction) {
    if (!contact || !messages) return null
    const resolved = await resolveSelection(selection)
    if (!resolved) {
      toast.show({ title: '所选模型不可用，请先在模型管理中确认已保存 API Key 并选择受支持的模型', tone: 'warn' })
      return null
    }
    setStarting(true)
    try {
      const accessToken = requireToken()
      // 已有同指纹记录时新建独立任务，避免覆盖旧报告或误用已完成任务。
      const existing = await listSessions(accessToken, { contactId: contact.id, limit: 50 })
      const fingerprint = existing.some((item) => item.fingerprint === baseFingerprint)
        ? `${baseFingerprint}:r${Date.now()}`
        : baseFingerprint
      const created = await createSession(accessToken, {
        source: 'contact',
        contactId: contact.id,
        conversationId: contact.conversationIds[0] ?? null,
        title: `${contact.displayName} · 关系报告`,
        fingerprint,
        contactName: contact.displayName,
        conversationTitle:
          contact.conversationIds.length > 1 ? '全部会话' : undefined,
        isGroup: contact.kind === 'group',
        messageTotal: messages.length,
        messageChars: charCount,
        provider: resolved.config.providerId,
        model: resolved.model,
      })
      setSession(created.item)
      await runner.run(created.item, resolved, action)
      return created.item
    } finally {
      setStarting(false)
    }
  }

  async function handleStart() {
    if (session && sessionFingerprintMatches) {
      await runWith(session, 'auto')
      return
    }
    await createAndRun(fingerprint, 'auto')
  }

  async function handleContinue() {
    if (!session) return
    const action: RunnerAction =
      session.status === 'saving'
        ? 'save'
        : session.messageTotal > 0 && session.cursor >= session.messageTotal
          ? 'report'
          : 'read'
    await runWith(session, action)
  }

  async function handleResumeSave() {
    if (!session) return
    await runWith(session, 'save')
  }

  async function handleGenerate() {
    if (!session) return
    await runWith(session, 'report')
  }

  async function handleRegenerate() {
    await createAndRun(`${fingerprint}:r${Date.now()}`, 'auto')
  }

  async function openExistingReport() {
    if (!session?.reportId) return
    const saved = await loadSavedReport(requireToken(), session.reportId)
    if (saved) {
      setViewing(saved.content as CloudReportContent)
      setReportOpen(true)
    }
  }

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        title={contact ? `生成关系报告 · ${contact.displayName}` : '生成关系报告'}
        description="读取该联系人全部云端聊天记录并生成报告；关闭窗口不会中断，进度保存在服务端。"
        size="md"
      >
        {loadError ? (
          <p role="alert" className="text-[12px] text-danger">
            {loadError}
          </p>
        ) : messages === null ? (
          <p className="flex items-center gap-2 text-[12px] text-ink-muted">
            <span className="size-3.5 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
            正在读取云端聊天记录…
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
              <Metric label="消息总数" value={messages.length.toLocaleString('zh-CN')} />
              <Metric
                label="有文本的消息"
                value={messages
                  .filter((item) => item.text.trim())
                  .length.toLocaleString('zh-CN')}
              />
              <Metric label="文本长度" value={`${charCount.toLocaleString('zh-CN')} 字`} />
              <Metric
                label="预计输入 Token"
                value={plan ? `约 ${plan.totalTokens.toLocaleString('zh-CN')}` : '—'}
              />
            </div>

            <ModelSelect
              options={options}
              selection={selection}
              onChange={setSelection}
              disabled={busy || Boolean(session && session.memory.length > 0)}
              hint={
                session && session.memory.length > 0
                  ? '该任务已有阅读记忆，切换模型会导致不同模型的记忆混合；如需换模型请重新分析。'
                  : undefined
              }
            />

            <ThinkingLevelSelect
              providerId={selection?.providerId}
              model={selection?.model}
              level={thinkingLevel}
              onChange={setThinkingLevel}
              disabled={busy}
            />

            {plan ? (
              <Card tone="muted" className="flex items-start gap-2 p-3">
                <Icon name="info" size={14} className="mt-0.5 shrink-0 text-ink-muted" />
                <p className="text-[11px] leading-relaxed text-ink-soft">
                  {plan.singleShot
                    ? `当前记录预计可以一次放入模型上下文（约 ${plan.totalTokens.toLocaleString('zh-CN')} tokens），将直接生成完整报告。`
                    : `记录超出单次可安全接收的容量（估算 ${plan.totalTokens.toLocaleString('zh-CN')} tokens > 上限 ${plan.budgetTokens.toLocaleString('zh-CN')}），将分 ${plan.ranges.length} 部分顺序阅读，每部分成功都会保存进度。`}
                  Token 为估算值，实际费用以供应商账单为准。
                </p>
              </Card>
            ) : null}

            {messages.length < 6 ? (
              <p className="text-[12px] text-warn">有效消息少于 6 条，暂不支持生成可靠报告。</p>
            ) : null}

            {session ? (
              <>
                <SessionStatusCard
                  session={session}
                  phase={runner.phase}
                  running={busy}
                  error={runner.error}
                  control={runner.control}
                  canPause={runner.phase?.kind === 'reading' || session.status === 'reading'}
                  onPause={runner.pause}
                  onStop={() => {
                    if (session) runner.stop(session)
                  }}
                  onContinue={() => void handleContinue()}
                  onGenerate={() => void handleGenerate()}
                  onViewReport={() => void openExistingReport()}
                  onResumeSave={() => void handleResumeSave()}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  className="self-start"
                  disabled={busy || messages.length < 6}
                  onClick={() => void handleRegenerate()}
                >
                  重新分析（生成新报告，不覆盖旧报告）
                </Button>
              </>
            ) : (
              <div className="flex flex-col gap-3">
                <label className="flex items-start gap-2 text-[12px] leading-relaxed text-ink-soft">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={consent}
                    onChange={(event) => setConsent(event.target.checked)}
                  />
                  我同意把该联系人的聊天内容发送给上方所选模型，用于生成本次关系分析报告。
                </label>
                <Button
                  variant="primary"
                  size="md"
                  disabled={busy || !consent || !selection || messages.length < 6}
                  onClick={() => void handleStart()}
                  className="self-start"
                >
                  {busy ? '正在分析…' : '开始生成报告'}
                </Button>
              </div>
            )}

            {runner.error ? <FailureNotice error={runner.error} /> : null}
          </div>
        )}
      </Dialog>

      <Dialog open={reportOpen} onClose={() => setReportOpen(false)} title="关系分析报告" size="lg">
        {viewing ? <CloudReportView content={viewing} /> : null}
      </Dialog>
    </>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-line bg-surface-muted/60 px-2 py-1.5">
      <p className="text-[10px] text-ink-muted">{label}</p>
      <p className="text-ink tabular-nums">{value}</p>
    </div>
  )
}

/** 读取当前登录 token；未登录时返回空串，由界面提示登录。 */
function safeToken(): string {
  try {
    return requireToken()
  } catch {
    return ''
  }
}
