import { useCallback, useEffect, useMemo, useState } from 'react'

import { LegacyMigrationCard } from '@/features/legacy/LegacyMigrationCard'

import { requireToken, useAuthStore } from '@/features/auth/store'
import { ModelSelect, ThinkingLevelSelect } from '@/features/analysis/AnalysisUi'
import { resolveSelection, useModelOptions } from '@/features/analysis/models'
import { useThinkingLevel } from '@/features/analysis/thinking-preference'
import { listReports } from '@/features/reports/cloud'
import { requestAdvisorReply, toAdvisorReport, buildArchiveDigest } from '@/features/advisor/ai'
import {
  deleteAdvisorSession,
  listAdvisorSessions,
  saveAdvisorSession,
} from '@/features/advisor/storage'
import { loadArchive } from '@/features/archive/cloud'
import { createFeedback } from '@/features/feedback/cloud'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import {
  advisorStyleLabels,
  type AdvisorAnalysis,
  type AdvisorContextKind,
  type AdvisorFeedback,
  type AdvisorMessage,
  type AdvisorReply,
  type AdvisorReportOption,
  type AdvisorSession,
} from '@/features/advisor/types'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { Input, Textarea } from '@/components/ui/Input'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { useToast } from '@/components/ui/Toast'

function formatDateTime(value: string | number): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '未知时间'
  const pad = (item: number) => String(item).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `advisor-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

const emptyFeedback: AdvisorFeedback = {
  helpful: null,
  resolved: null,
  reaction: '',
  note: '',
}

function replyBadgeTone(style: AdvisorReply['style']) {
  if (style === 'gentle') return 'success' as const
  if (style === 'direct') return 'warn' as const
  if (style === 'tactful') return 'outline' as const
  return 'accent' as const
}

function AnalysisBlock({ analysis }: { analysis: AdvisorAnalysis }) {
  const rows: Array<{ label: string; value: string }> = [
    { label: '真正想解决', value: analysis.goal },
    { label: '当前状态', value: analysis.situation },
    { label: '可能的偏差', value: analysis.gap },
    { label: '可能带来的感受', value: analysis.impact },
  ].filter((row) => row.value.trim().length > 0)

  return (
    <div className="flex flex-col gap-3 rounded-md border border-line bg-surface-muted/40 p-3">
      <p className="text-[12px] font-medium text-ink">沟通分析</p>
      {rows.length > 0 ? (
        <dl className="grid gap-2 sm:grid-cols-2">
          {rows.map((row) => (
            <div key={row.label} className="flex flex-col gap-0.5">
              <dt className="text-[10px] text-ink-muted">{row.label}</dt>
              <dd className="text-[12px] leading-relaxed text-ink-soft">{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {[
        { title: '风险', items: analysis.risks },
        { title: '下一步', items: analysis.nextSteps },
        { title: '不确定的地方', items: analysis.uncertainty },
      ]
        .filter((group) => group.items.length > 0)
        .map((group) => (
          <div key={group.title} className="flex flex-col gap-1">
            <p className="text-[10px] text-ink-muted">{group.title}</p>
            <ul className="flex list-disc flex-col gap-1 pl-4 text-[12px] leading-relaxed text-ink-soft">
              {group.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ))}
    </div>
  )
}

function feedbackPrompt(feedback: AdvisorFeedback): string {
  return [
    feedback.note.trim(),
    feedback.reaction.trim() ? `实际沟通后对方的反应：${feedback.reaction.trim()}` : '',
  ]
    .filter(Boolean)
    .join('；')
}

export function AdvisorWorkbench({ initialContactId }: { initialContactId?: string | null }) {
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const user = useAuthStore((state) => state.user)
  const toast = useToast()
  const { options, selection, setSelection } = useModelOptions('advisor')
  const [thinkingLevel, setThinkingLevel] = useThinkingLevel(user?.id)

  const [reports, setReports] = useState<AdvisorReportOption[] | null>(null)
  const [reportsError, setReportsError] = useState<string | null>(null)
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [contextKind, setContextKind] = useState<AdvisorContextKind>('none')
  const [archiveDigest, setArchiveDigest] = useState('')
  const [contact, setContact] = useState<CloudContactOverview | null>(null)

  const [sessions, setSessions] = useState<AdvisorSession[]>([])
  const [session, setSession] = useState<AdvisorSession | null>(null)

  const [problem, setProblem] = useState('')
  const [otherMessage, setOtherMessage] = useState('')
  const [intent, setIntent] = useState('')
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [followUp, setFollowUp] = useState('')
  const [regenerating, setRegenerating] = useState(false)

  const [editing, setEditing] = useState<{ messageId: string; index: number; text: string } | null>(
    null,
  )
  const [feedback, setFeedback] = useState<AdvisorFeedback>(emptyFeedback)
  const [feedbackSaving, setFeedbackSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<AdvisorSession | null>(null)

  const selectedReport = useMemo(
    () => (reports ?? []).find((item) => item.id === selectedReportId) ?? null,
    [reports, selectedReportId],
  )

  /** 从联系人档案进入时，只展示该联系人的报告，避免跨联系人背景混用。 */
  const availableReports = useMemo(() => {
    if (!initialContactId) return reports ?? []
    return (reports ?? []).filter((item) => item.contactId === initialContactId)
  }, [initialContactId, reports])

  const sessionReport = useMemo(() => {
    if (!session?.reportId) return null
    return (reports ?? []).find((item) => item.id === session.reportId) ?? null
  }, [reports, session])

  const persist = useCallback(
    async (next: AdvisorSession) => {
      setSession(next)
      setSessions((previous) => {
        const merged = previous.filter((item) => item.id !== next.id)
        return [next, ...merged].sort((a, b) => b.updatedAt - a.updatedAt)
      })
      try {
        await saveAdvisorSession(requireToken(), next)
      } catch {
        toast.show({
          title: '咨询历史未能保存到云端',
          description: '当前页面仍可继续使用；请检查登录状态后重试。',
          tone: 'warn',
        })
      }
    },
    [toast],
  )

  useEffect(() => {
    if (!authenticated || !user) return
    let active = true
    const timer = window.setTimeout(() => {
      const token = requireToken()
      Promise.all([
        listReports(token, 200),
        listAdvisorSessions(token, user.id, initialContactId ?? undefined),
        initialContactId ? listContactOverview(token) : Promise.resolve([] as CloudContactOverview[]),
      ])
        .then(async ([reportItems, history, overview]) => {
          if (!active) return
          const mapped = reportItems
            .map(toAdvisorReport)
            .filter((item): item is AdvisorReportOption => item !== null)
          setReports(mapped)
          setSessions(history)
          setReportsError(null)
          if (!initialContactId) return

          setContact(overview.find((item) => item.id === initialContactId) ?? null)
          try {
            // 默认关联该联系人的长期关系档案摘要；读取失败时退回报告或通用咨询。
            const archiveResult = await loadArchive(token, initialContactId)
            const digest = archiveResult.item
              ? buildArchiveDigest(archiveResult.item, archiveResult.stages)
              : ''
            if (!active) return
            setArchiveDigest(digest)
            if (digest) {
              setContextKind('archive')
              setSelectedReportId(null)
              return
            }
          } catch {
            if (!active) return
            setArchiveDigest('')
          }
          const latest = mapped.find((item) => item.contactId === initialContactId)
          if (latest) {
            setContextKind('report')
            setSelectedReportId(latest.id)
          }
        })
        .catch((cause) => {
          if (!active) return
          setReports([])
          setReportsError(cause instanceof Error ? cause.message : '读取关系报告失败')
        })
    }, 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [authenticated, initialContactId, user])

  async function reloadAdvisorHistory() {
    if (!user) return
    try {
      const history = await listAdvisorSessions(
        requireToken(),
        user.id,
        initialContactId ?? undefined,
      )
      setSessions(history)
    } catch {
      // 历史刷新失败不影响当前页面；旧数据仍保留在本机。
    }
  }

  async function resolveProvider() {
    const provider = await resolveSelection(selection)
    if (!provider) {
      toast.show({
        title: '所选模型不可用，请先在模型管理中保存 API Key 并选择模型',
        tone: 'warn',
      })
      return null
    }
    return provider
  }

  function resetConversation() {
    setSession(null)
    setProblem('')
    setOtherMessage('')
    setIntent('')
    setFollowUp('')
    setConsent(false)
    setError(null)
    setEditing(null)
    setFeedback(emptyFeedback)
  }

  function selectReport(report: AdvisorReportOption | null) {
    const nextId = report?.id ?? null
    const changed = session
      ? nextId !== session.reportId || session.contextKind !== (report ? 'report' : 'none')
      : false
    setPickerOpen(false)
    setContextKind(report ? 'report' : 'none')
    setArchiveDigest('')
    setSelectedReportId(nextId)
    if (changed) {
      resetConversation()
      setContextKind(report ? 'report' : 'none')
      setSelectedReportId(nextId)
      toast.show({
        title: report ? '已切换关系报告，请开始新的咨询' : '已切换为通用咨询，请开始新的咨询',
        tone: 'info',
      })
    }
  }

  function selectArchive() {
    if (!archiveDigest) return
    setPickerOpen(false)
    setContextKind('archive')
    setSelectedReportId(null)
    if (session) {
      resetConversation()
      setContextKind('archive')
      toast.show({ title: '已切换为长期关系档案，请开始新的咨询', tone: 'info' })
    }
  }

  async function startConsultation() {
    if (!user) return
    const question = problem.trim()
    if (!question) {
      setError('请先描述你当前的沟通问题。')
      return
    }
    if (!selection) {
      setError('请先在模型管理中选择一个可用模型。')
      return
    }
    if (!consent) {
      setError('请先确认本次发送的内容。')
      return
    }
    const provider = await resolveProvider()
    if (!provider) return

    setBusy(true)
    setError(null)
    try {
      const result = await requestAdvisorReply({
        provider,
        thinkingLevel,
        report: selectedReport
          ? {
              title: selectedReport.title,
              createdAt: selectedReport.createdAt,
              content: selectedReport.content,
            }
          : null,
        archiveDigest: contextKind === 'archive' ? archiveDigest : null,
        problem: question,
        otherMessage: otherMessage.trim(),
        intent: intent.trim(),
      })
      const now = Date.now()
      const userMessage: AdvisorMessage = {
        id: newId(),
        role: 'user',
        at: now,
        text: question,
      }
      const assistantMessage: AdvisorMessage = {
        id: newId(),
        role: 'assistant',
        at: now + 1,
        text: result.message,
        analysis: result.analysis,
        replies: result.replies,
      }
      const next: AdvisorSession = {
        id: newId(),
        userId: user.id,
        contextKind,
        reportId: selectedReport?.id ?? null,
        reportTitle: selectedReport?.title ?? null,
        contactId: selectedReport?.contactId ?? contact?.id ?? initialContactId ?? null,
        contactName: selectedReport?.contactName ?? contact?.displayName ?? null,
        reportCreatedAt: selectedReport?.createdAt ?? null,
        archiveDigest: contextKind === 'archive' ? archiveDigest : undefined,
        problem: question,
        otherMessage: otherMessage.trim(),
        intent: intent.trim(),
        createdAt: now,
        updatedAt: now,
        messages: [userMessage, assistantMessage],
        feedback: emptyFeedback,
      }
      await persist(next)
      setFeedback(emptyFeedback)
      setProblem('')
      setOtherMessage('')
      setIntent('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '顾问请求失败')
    } finally {
      setBusy(false)
    }
  }

  async function sendFollowUp() {
    if (!session) return
    const text = followUp.trim()
    if (!text) return
    const provider = await resolveProvider()
    if (!provider) return
    setBusy(true)
    setError(null)
    try {
      const result = await requestAdvisorReply({
        provider,
        thinkingLevel,
        report: sessionReport
          ? {
              title: sessionReport.title,
              createdAt: sessionReport.createdAt,
              content: sessionReport.content,
            }
          : null,
        archiveDigest: session.contextKind === 'archive' ? (session.archiveDigest ?? '') : null,
        problem: text,
        otherMessage: session.otherMessage,
        intent: session.intent,
        history: session.messages,
        feedback: feedbackPrompt(session.feedback),
      })
      const now = Date.now()
      const next: AdvisorSession = {
        ...session,
        updatedAt: now,
        messages: [
          ...session.messages,
          { id: newId(), role: 'user', at: now, text },
          {
            id: newId(),
            role: 'assistant',
            at: now + 1,
            text: result.message,
            analysis: result.analysis,
            replies: result.replies,
          },
        ],
      }
      await persist(next)
      setFollowUp('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '顾问请求失败')
    } finally {
      setBusy(false)
    }
  }

  async function regenerate() {
    if (!session) return
    const lastAssistantIndex = [...session.messages]
      .map((message, index) => ({ message, index }))
      .reverse()
      .find((item) => item.message.role === 'assistant')?.index
    if (lastAssistantIndex === undefined) return
    const previous = session.messages.slice(0, lastAssistantIndex)
    const lastUser = [...previous].reverse().find((message) => message.role === 'user')
    if (!lastUser) return
    const provider = await resolveProvider()
    if (!provider) return

    setRegenerating(true)
    setError(null)
    try {
      const history =
        previous.lastIndexOf(lastUser) >= 0
          ? previous.slice(0, previous.lastIndexOf(lastUser))
          : previous
      const result = await requestAdvisorReply({
        provider,
        thinkingLevel,
        report: sessionReport
          ? {
              title: sessionReport.title,
              createdAt: sessionReport.createdAt,
              content: sessionReport.content,
            }
          : null,
        archiveDigest: session.contextKind === 'archive' ? (session.archiveDigest ?? '') : null,
        problem: lastUser.text,
        otherMessage: session.otherMessage,
        intent: session.intent,
        history,
        feedback: feedbackPrompt(session.feedback),
        regenerate: true,
      })
      const now = Date.now()
      const next: AdvisorSession = {
        ...session,
        updatedAt: now,
        messages: [
          ...previous,
          {
            id: newId(),
            role: 'assistant',
            at: now,
            text: result.message,
            analysis: result.analysis,
            replies: result.replies,
          },
        ],
      }
      await persist(next)
      setEditing(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重新生成失败')
    } finally {
      setRegenerating(false)
    }
  }

  async function copyReply(reply: AdvisorReply) {
    try {
      await navigator.clipboard.writeText(reply.text)
      toast.show({ title: '回复已复制', tone: 'success' })
    } catch {
      toast.show({ title: '复制失败，请手动选择文本', tone: 'warn' })
    }
  }

  async function saveEditedReply() {
    if (!session || !editing) return
    const next: AdvisorSession = {
      ...session,
      updatedAt: Date.now(),
      messages: session.messages.map((message) =>
        message.id === editing.messageId && message.replies
          ? {
              ...message,
              replies: message.replies.map((reply, index) =>
                index === editing.index ? { ...reply, text: editing.text.trim() } : reply,
              ),
            }
          : message,
      ),
    }
    await persist(next)
    setEditing(null)
    toast.show({ title: '回复已保存为你的版本', tone: 'success' })
  }

  async function saveFeedback() {
    if (!session) return
    setFeedbackSaving(true)
    try {
      await persist({ ...session, updatedAt: Date.now(), feedback })
      // 同步一条“现实反馈”：与聊天事实分开保存，代表用户主观记录。
      if (
        session.contactId &&
        (feedback.reaction.trim() ||
          feedback.note.trim() ||
          feedback.helpful !== null ||
          feedback.resolved !== null)
      ) {
        try {
          await createFeedback(requireToken(), {
            contactId: session.contactId,
            consultationId: session.id,
            kind: 'advisor_outcome',
            adopted: null,
            sentText: '',
            reaction: feedback.reaction.trim(),
            expectedMet:
              feedback.resolved === true
                ? 'achieved'
                : feedback.resolved === false
                  ? 'not_achieved'
                  : null,
            effectivePoints: feedback.helpful === true ? '用户反馈本次建议有帮助' : '',
            aiMisjudgements:
              feedback.helpful === false ? feedback.note.trim() || '用户反馈本次建议没有帮助' : '',
            laterUnderstanding:
              feedback.helpful !== false ? feedback.note.trim() : '',
          })
        } catch {
          toast.show({
            title: '咨询反馈已保存，但现实反馈同步失败',
            description: '可在联系人「关系档案 → 现实反馈」中重新记录。',
            tone: 'warn',
          })
          return
        }
      }
      toast.show({ title: '反馈已记录', tone: 'success' })
    } finally {
      setFeedbackSaving(false)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || !user) return
    try {
      await deleteAdvisorSession(requireToken(), deleteTarget.id)
      setSessions((previous) => previous.filter((item) => item.id !== deleteTarget.id))
      if (session?.id === deleteTarget.id) resetConversation()
      toast.show({ title: '咨询记录已删除', tone: 'info' })
    } catch {
      toast.show({ title: '删除失败，请重试', tone: 'danger' })
    } finally {
      setDeleteTarget(null)
    }
  }

  function openSession(item: AdvisorSession) {
    setSession(item)
    setContextKind(item.contextKind ?? (item.reportId ? 'report' : 'none'))
    setArchiveDigest(item.archiveDigest ?? '')
    setSelectedReportId(item.reportId)
    setFeedback(item.feedback)
    setFollowUp('')
    setError(null)
    setEditing(null)
  }

  if (!authenticated) {
    return (
      <EmptyState
        icon="shield"
        title="无法读取本机数据"
        description="请通过桌面 Relation 图标启动本机服务后再试。"
      />
    )
  }

  const lastAssistant = [...(session?.messages ?? [])].reverse().find((item) => item.role === 'assistant')
  const reportContextTitle = session
    ? session.contextKind === 'archive'
      ? '长期关系档案摘要'
      : (session.reportTitle ?? '未选择关系报告（通用咨询）')
    : contextKind === 'archive'
      ? '长期关系档案摘要'
      : (selectedReport?.title ?? '未选择关系报告（通用咨询）')
  const reportContextContact = session
    ? (session.contactName ?? contact?.displayName ?? '通用咨询')
    : (contact?.displayName ?? selectedReport?.contactName ?? '通用咨询')
  const usingNoContext = session ? session.contextKind === 'none' && !session.reportId : contextKind === 'none'

  return (
    <>
      <div className="grid gap-5 lg:grid-cols-[300px_minmax(0,1fr)]">
        <aside className="flex flex-col gap-4">
          <Card className="flex flex-col gap-3 p-4">
            <SectionHeading level={3} title="关系背景" description="基于已生成的分析报告。" />
            <div className="flex flex-col gap-1 rounded-md border border-line bg-surface-muted/40 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] font-medium text-ink">{reportContextTitle}</span>
                {selectedReport ? (
                  <Badge tone={selectedReport.status === 'completed' ? 'success' : 'outline'}>
                    {selectedReport.status === 'completed' ? '已完成' : selectedReport.status}
                  </Badge>
                ) : null}
              </div>
              <span className="text-[11px] text-ink-muted">{reportContextContact}</span>
              {session?.reportCreatedAt ? (
                <span className="text-[10px] text-ink-muted">
                  生成于 {formatDateTime(session.reportCreatedAt)}
                </span>
              ) : selectedReport ? (
                <span className="text-[10px] text-ink-muted">
                  生成于 {formatDateTime(selectedReport.createdAt)}
                </span>
              ) : null}
            </div>
            <Button size="sm" variant="secondary" onClick={() => setPickerOpen(true)} disabled={busy}>
              选择关系背景
            </Button>
            {usingNoContext ? (
              <p className="text-[11px] leading-relaxed text-warn">
                未选择关系背景：AI 不了解你们的过去，只会基于本次描述给出通用建议。
              </p>
            ) : null}
            {reportsError ? <p className="text-[11px] text-danger">{reportsError}</p> : null}
          </Card>

          <Card className="flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between gap-2">
              <SectionHeading level={3} title="历史咨询" />
              <Button size="sm" variant="ghost" onClick={resetConversation} disabled={busy}>
                新建
              </Button>
            </div>
            <LegacyMigrationCard
              mode="advisor"
              currentContact={
                contact ? { id: contact.id, displayName: contact.displayName } : undefined
              }
              onImported={() => void reloadAdvisorHistory()}
            />
            {sessions.length === 0 ? (
              <p className="text-[12px] text-ink-muted">还没有保存的咨询记录。</p>
            ) : (
              <ul className="flex max-h-[420px] flex-col gap-1.5 overflow-y-auto">
                {sessions.map((item) => (
                  <li key={item.id}>
                    <div
                      className={`flex flex-col gap-1 rounded-md border px-2.5 py-2 ${
                        session?.id === item.id
                          ? 'border-accent/40 bg-accent-soft/30'
                          : 'border-line bg-surface'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => openSession(item)}
                        className="flex flex-col gap-0.5 text-left"
                      >
                        <span className="truncate text-[12px] text-ink">
                          {item.contactName ?? '通用咨询'} · {item.problem.slice(0, 24) || '咨询'}
                        </span>
                        <span className="text-[10px] text-ink-muted">
                          {formatDateTime(item.updatedAt)}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(item)}
                        className="self-start text-[10px] text-ink-muted hover:text-danger"
                      >
                        删除
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-[10px] leading-relaxed text-ink-muted">
              咨询历史保存在你的 Relation 账号中，刷新或换浏览器后仍可恢复；只保存问题、建议与反馈，不保存完整聊天记录。
            </p>
          </Card>
        </aside>

        <section className="flex min-w-0 flex-col gap-4">
          {!session ? (
            <Card className="flex flex-col gap-4 p-5">
              <SectionHeading
                level={2}
                title="描述你现在的沟通问题"
                description="用自然语言即可，不需要填写问卷。"
              />
              <Textarea
                label="当前问题"
                placeholder="例如：我不知道该怎么回复她；我感觉她最近有点冷淡；我们刚争执完，不知道怎么处理。"
                rows={4}
                value={problem}
                onChange={(event) => setProblem(event.target.value)}
                disabled={busy}
              />
              <Textarea
                label="对方刚发来的消息（可选）"
                rows={3}
                value={otherMessage}
                onChange={(event) => setOtherMessage(event.target.value)}
                disabled={busy}
              />
              <Textarea
                label="你真正想表达的意思（可选）"
                rows={3}
                value={intent}
                onChange={(event) => setIntent(event.target.value)}
                disabled={busy}
              />
              <ModelSelect
                options={options}
                selection={selection}
                onChange={setSelection}
                disabled={busy}
                hint="顾问与分析共用同一套模型配置与 API Key。"
              />
              <ThinkingLevelSelect
                providerId={selection?.providerId}
                model={selection?.model}
                level={thinkingLevel}
                onChange={setThinkingLevel}
                disabled={busy}
              />
              <div className="flex flex-col gap-1 rounded-md border border-line bg-surface-muted/40 px-3 py-2 text-[11px] leading-relaxed text-ink-muted">
                <span>
                  本次会发送：所选关系背景的结论摘要（报告或长期档案）、你的问题与补充信息；不会发送原始聊天记录。
                </span>
                <span>调用模型会产生 token 费用；切换关系背景后需要重新确认。</span>
              </div>
              <label className="flex items-start gap-2 text-[12px] leading-relaxed text-ink-soft">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={consent}
                  onChange={(event) => setConsent(event.target.checked)}
                  disabled={busy}
                />
                我确认将上述内容发送给所选模型，用于本次沟通建议。
              </label>
              {error ? <p className="text-[12px] text-danger">{error}</p> : null}
              <Button
                variant="primary"
                className="self-start"
                disabled={busy || !problem.trim() || !consent}
                onClick={() => void startConsultation()}
              >
                {busy ? '正在生成…' : '开始咨询'}
              </Button>
            </Card>
          ) : (
            <div className="flex flex-col gap-4">
              <Card className="flex flex-wrap items-center justify-between gap-2 p-4">
                <div className="flex min-w-0 flex-col">
                  <span className="truncate text-[13px] font-medium text-ink">
                    {session.contactName ?? '通用咨询'} · {session.problem.slice(0, 40)}
                  </span>
                  <span className="text-[10px] text-ink-muted">
                    关系背景：
                    {session.contextKind === 'archive'
                      ? '长期关系档案摘要'
                      : (session.reportTitle ?? '未选择报告')}
                    {session.reportCreatedAt ? ` · 生成于 ${formatDateTime(session.reportCreatedAt)}` : ''}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setPickerOpen(true)} disabled={busy}>
                    更换报告
                  </Button>
                  <Button size="sm" variant="secondary" onClick={resetConversation} disabled={busy}>
                    新建咨询
                  </Button>
                </div>
              </Card>

              {session.reportId && reports !== null && !sessionReport ? (
                <Card tone="muted" className="px-4 py-2 text-[11px] text-warn">
                  原报告已不可用，本次追问将只使用已保存的咨询上下文。
                </Card>
              ) : null}

              <div className="flex flex-col gap-3">
                {session.messages.map((message) =>
                  message.role === 'user' ? (
                    <Card key={message.id} className="ml-auto w-full max-w-[92%] p-4 sm:max-w-[80%]">
                      <p className="text-[10px] text-ink-muted">你 · {formatDateTime(message.at)}</p>
                      <p className="mt-1 text-[13px] leading-relaxed whitespace-pre-wrap text-ink">
                        {message.text}
                      </p>
                    </Card>
                  ) : (
                    <Card key={message.id} className="flex flex-col gap-3 p-4">
                      <p className="text-[10px] text-ink-muted">顾问 · {formatDateTime(message.at)}</p>
                      {message.text ? (
                        <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                          {message.text}
                        </p>
                      ) : null}
                      {message.analysis ? <AnalysisBlock analysis={message.analysis} /> : null}
                      {(message.replies ?? []).length > 0 ? (
                        <div className="flex flex-col gap-2">
                          <p className="text-[12px] font-medium text-ink">可以直接使用的回复</p>
                          {(message.replies ?? []).map((reply, index) => {
                            const isEditing =
                              editing?.messageId === message.id && editing.index === index
                            return (
                              <div
                                key={`${message.id}-${index}`}
                                className="flex flex-col gap-2 rounded-md border border-line bg-surface px-3 py-2.5"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <Badge tone={replyBadgeTone(reply.style)}>
                                    {advisorStyleLabels[reply.style]}
                                  </Badge>
                                  <div className="flex gap-2">
                                    <button
                                      type="button"
                                      className="text-[11px] text-accent hover:underline"
                                      onClick={() => void copyReply(reply)}
                                    >
                                      复制
                                    </button>
                                    <button
                                      type="button"
                                      className="text-[11px] text-ink-muted hover:text-ink"
                                      onClick={() =>
                                        setEditing({ messageId: message.id, index, text: reply.text })
                                      }
                                    >
                                      编辑
                                    </button>
                                  </div>
                                </div>
                                {isEditing ? (
                                  <>
                                    <textarea
                                      className="min-h-20 w-full rounded-md border border-line bg-surface px-2.5 py-2 text-[12px] leading-relaxed text-ink"
                                      value={editing.text}
                                      onChange={(event) =>
                                        setEditing({ ...editing, text: event.target.value })
                                      }
                                    />
                                    <div className="flex gap-2">
                                      <Button size="sm" onClick={() => void saveEditedReply()}>
                                        保存修改
                                      </Button>
                                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                                        取消
                                      </Button>
                                    </div>
                                  </>
                                ) : (
                                  <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                                    {reply.text}
                                  </p>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      ) : null}
                      {lastAssistant?.id === message.id ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy || regenerating}
                            onClick={() => void regenerate()}
                          >
                            {regenerating ? '重新生成中…' : '换一种表达'}
                          </Button>
                          <span className="text-[10px] text-ink-muted">会再次调用模型并产生费用</span>
                        </div>
                      ) : null}
                    </Card>
                  ),
                )}
              </div>

              {error ? <p className="text-[12px] text-danger">{error}</p> : null}

              <Card className="flex flex-col gap-2 p-4">
                <ThinkingLevelSelect
                  providerId={selection?.providerId}
                  model={selection?.model}
                  level={thinkingLevel}
                  onChange={setThinkingLevel}
                  disabled={busy}
                />
                <Textarea
                  label="继续追问"
                  rows={3}
                  placeholder="例如：为什么这样回复更合适？如果对方继续回避怎么办？"
                  value={followUp}
                  onChange={(event) => setFollowUp(event.target.value)}
                  disabled={busy}
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] text-ink-muted">继续追问会再次调用模型并产生费用。</span>
                  <Button
                    size="sm"
                    disabled={busy || !followUp.trim()}
                    onClick={() => void sendFollowUp()}
                  >
                    {busy ? '等待回复…' : '发送'}
                  </Button>
                </div>
              </Card>

              <Card className="flex flex-col gap-3 p-4">
                <SectionHeading level={3} title="这次建议有帮助吗" description="反馈只保存在本机，用于调整后续建议。" />
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant={feedback.helpful === true ? 'secondary' : 'ghost'}
                    onClick={() => setFeedback((previous) => ({ ...previous, helpful: true }))}
                  >
                    有帮助
                  </Button>
                  <Button
                    size="sm"
                    variant={feedback.helpful === false ? 'secondary' : 'ghost'}
                    onClick={() => setFeedback((previous) => ({ ...previous, helpful: false }))}
                  >
                    没帮助
                  </Button>
                  <Button
                    size="sm"
                    variant={feedback.resolved === true ? 'secondary' : 'ghost'}
                    onClick={() => setFeedback((previous) => ({ ...previous, resolved: true }))}
                  >
                    已解决
                  </Button>
                  <Button
                    size="sm"
                    variant={feedback.resolved === false ? 'secondary' : 'ghost'}
                    onClick={() => setFeedback((previous) => ({ ...previous, resolved: false }))}
                  >
                    未解决
                  </Button>
                </div>
                <Textarea
                  label="实际沟通后对方的反应（可选）"
                  rows={2}
                  value={feedback.reaction}
                  onChange={(event) =>
                    setFeedback((previous) => ({ ...previous, reaction: event.target.value }))
                  }
                />
                <Input
                  label="希望 AI 下次怎么调整（可选）"
                  value={feedback.note}
                  onChange={(event) =>
                    setFeedback((previous) => ({ ...previous, note: event.target.value }))
                  }
                />
                <Button
                  size="sm"
                  variant="secondary"
                  className="self-start"
                  disabled={feedbackSaving}
                  onClick={() => void saveFeedback()}
                >
                  {feedbackSaving ? '保存中…' : '保存反馈'}
                </Button>
              </Card>
            </div>
          )}
        </section>
      </div>

      <Dialog
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title="选择关系背景"
        description="顾问只读取关系档案或报告的结构化结论，不会重新分析原始聊天记录。"
        size="lg"
      >
        <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto">
          <button
            type="button"
            onClick={() => selectReport(null)}
            className={`flex flex-col gap-1 rounded-md border px-3 py-2.5 text-left ${
              !selectedReportId && contextKind === 'none'
                ? 'border-accent/40 bg-accent-soft/30'
                : 'border-line bg-surface'
            }`}
          >
            <span className="text-[13px] font-medium text-ink">不使用历史背景（通用咨询）</span>
            <span className="text-[11px] text-ink-muted">AI 不了解你们的过去，只基于本次描述回答。</span>
          </button>
          {archiveDigest ? (
            <button
              type="button"
              onClick={selectArchive}
              className={`flex flex-col gap-1 rounded-md border px-3 py-2.5 text-left ${
                contextKind === 'archive'
                  ? 'border-accent/40 bg-accent-soft/30'
                  : 'border-line bg-surface'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium text-ink">长期关系档案摘要</span>
                <Badge tone="accent">推荐</Badge>
              </div>
              <span className="text-[11px] text-ink-soft">
                使用基线、当前状态与最近阶段结论；不额外调用模型。
              </span>
            </button>
          ) : null}
          {availableReports.length === 0 ? (
            <p className="px-1 py-4 text-[12px] text-ink-muted">
              还没有可用的关系报告，可以直接开始通用咨询。
            </p>
          ) : (
            availableReports.map((report) => (
              <button
                key={report.id}
                type="button"
                onClick={() => selectReport(report)}
                className={`flex flex-col gap-1 rounded-md border px-3 py-2.5 text-left ${
                  selectedReportId === report.id
                    ? 'border-accent/40 bg-accent-soft/30'
                    : 'border-line bg-surface'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-medium text-ink">{report.contactName}</span>
                  <Badge tone={report.status === 'completed' ? 'success' : 'outline'}>
                    {report.status === 'completed' ? '已完成' : report.status}
                  </Badge>
                </div>
                <span className="text-[11px] text-ink-soft">{report.title}</span>
                <span className="text-[10px] text-ink-muted">{formatDateTime(report.createdAt)}</span>
              </button>
            ))
          )}
        </div>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="删除这条咨询记录？"
        description="只删除云端保存的这次咨询，不影响关系报告与聊天记录。"
        size="sm"
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button size="sm" variant="danger" onClick={() => void confirmDelete()}>
              确认删除
            </Button>
          </>
        }
      >
        <p className="text-[12px] text-ink-soft">
          {deleteTarget ? `${deleteTarget.contactName ?? '通用咨询'} · ${deleteTarget.problem.slice(0, 40)}` : ''}
        </p>
      </Dialog>
    </>
  )
}
