import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select, Textarea } from '@/components/ui/Input'
import { ModelSelect } from '@/features/analysis/AnalysisUi'
import { resolveSelection, useModelOptions } from '@/features/analysis/models'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { setFeatureDefault } from '@/features/provider-settings/storage'
import { routes } from '@/constants/navigation'
import { requestAdvisorTurn, requestReportFusion } from './ai'
import { listAdvisorSessions } from './storage'
import type { AdvisorSession } from './types'
import {
  getAdvisorWorkspace,
  listAdvisorReports,
  prepareAdvisorReport,
  updateAdvisorWorkspace,
  type AdvisorReportOption,
  type AdvisorAction,
  type AdvisorChatMessage,
  type AdvisorWorkspace,
  type ReportSource,
} from './workspace'
import { AdvisorMemoryDialog } from './AdvisorMemoryDialog'

const shortcuts = ['我应该怎么回复？', '帮我理解这次沟通。', '怎样改善我们的沟通？']
const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

export function AdvisorWorkbench({ initialContactId }: { initialContactId?: string | null }) {
  const user = useAuthStore((state) => state.user)
  const [contactId, setContactId] = useState(initialContactId ?? '')
  const [contacts, setContacts] = useState<CloudContactOverview[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!user) return
    let active = true
    Promise.resolve()
      .then(() => listContactOverview(requireToken()))
      .then(
        (items) => {
          if (active) setContacts(items)
        },
        () => {
          if (active) setError('无法读取本机联系人。')
        },
      )
    return () => {
      active = false
    }
  }, [user])

  const contact = contacts?.find((item) => item.id === contactId)
  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div className="max-w-md">
        <Select
          label="联系人"
          value={contact?.id ?? ''}
          disabled={!contacts || busy}
          onChange={(event) => setContactId(event.target.value)}
        >
          <option value="">{contacts ? '选择联系人' : '正在读取联系人…'}</option>
          {contacts?.map((item) => (
            <option key={item.id} value={item.id}>
              {item.displayName} ·{' '}
              {item.source === 'qq' ? 'QQ' : item.source === 'wechat' ? '微信' : '文件导入'}
            </option>
          ))}
        </Select>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {!user ? (
        <p className="text-sm text-ink-muted">需要通过本机 Relation 服务打开沟通顾问。</p>
      ) : null}
      {contact && user ? (
        <AdvisorConversation
          key={`${user.id}:${contact.id}`}
          contact={contact}
          userId={user.id}
          onBusyChange={setBusy}
        />
      ) : contacts && !error ? (
        <p className="rounded-lg bg-surface-muted px-4 py-3 text-sm text-ink-muted">
          选择联系人，再关联一份关系分析报告。
        </p>
      ) : null}
    </div>
  )
}

function AdvisorConversation({
  contact,
  userId,
  onBusyChange,
}: {
  contact: CloudContactOverview
  userId: string
  onBusyChange: (busy: boolean) => void
}) {
  const { options, selection, setSelection, loaded } = useModelOptions('advisor')
  const [state, setState] = useState<AdvisorWorkspace | null>(null)
  const [older, setOlder] = useState<AdvisorChatMessage[]>([])
  const [before, setBefore] = useState<number | null>(null)
  const [reports, setReports] = useState<AdvisorReportOption[]>([])
  const [legacy, setLegacy] = useState<AdvisorSession[]>([])
  const [loadError, setLoadError] = useState('')
  const [reportError, setReportError] = useState('')
  const [reportOpen, setReportOpen] = useState(false)
  const [source, setSource] = useState<ReportSource | null>(null)
  const pendingFusion = useRef<{
    fingerprint: string
    result: Awaited<ReturnType<typeof requestReportFusion>>
  } | null>(null)
  const [merging, setMerging] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [modelSaving, setModelSaving] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<{
    revision: string | null
    action: Extract<AdvisorAction, { kind: 'turn' }>
  } | null>(null)
  const [feedback, setFeedback] = useState<{
    turnId: string
    helpful: boolean
    note: string
  } | null>(null)
  const controller = useRef<AbortController | null>(null)
  const locked = useRef(false)
  const alive = useRef(true)
  const transcript = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const scrollOnUpdate = useRef(true)

  function applyState(next: AdvisorWorkspace) {
    setState(next)
    setOlder([])
    setBefore(next.before)
  }

  useEffect(() => {
    alive.current = true
    let active = true
    const token = requireToken()
    getAdvisorWorkspace(token, contact.id).then(
      (item) => {
        if (active) applyState(item)
      },
      () => {
        if (active) setLoadError('无法读取该联系人的顾问工作区。')
      },
    )
    listAdvisorSessions(token, userId, contact.id).then(
      (items) => {
        if (active) setLegacy(items)
      },
      () => {
        /* 新对话可以继续使用，旧记录仍留在本机。 */
      },
    )
    return () => {
      active = false
      alive.current = false
      controller.current?.abort()
      onBusyChange(false)
    }
  }, [contact.id, userId, onBusyChange])

  useEffect(() => {
    if (!reportOpen) return
    let active = true
    listAdvisorReports(requireToken(), contact.id).then(
      (items) => {
        if (active) {
          setReports(items)
          setReportError('')
        }
      },
      () => {
        if (active) {
          setReports([])
          setReportError('无法读取已有报告，仍可上传报告文件。')
        }
      },
    )
    return () => {
      active = false
    }
  }, [contact.id, reportOpen])

  useEffect(() => {
    if (scrollOnUpdate.current && transcript.current)
      transcript.current.scrollTop = transcript.current.scrollHeight
  }, [state?.messages])

  async function run(task: () => Promise<void>): Promise<boolean> {
    if (locked.current) return false
    locked.current = true
    setBusy(true)
    onBusyChange(true)
    setError('')
    try {
      await task()
      return true
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : '操作失败，请重试。')
      return false
    } finally {
      locked.current = false
      if (alive.current) {
        setBusy(false)
        onBusyChange(false)
      }
    }
  }

  async function mutate(action: AdvisorAction) {
    if (!state || pending) return false
    return run(async () => {
      const next = await updateAdvisorWorkspace(requireToken(), contact.id, state.revision, action)
      if (alive.current) applyState(next)
    })
  }

  async function persistTurn(turn: NonNullable<typeof pending>) {
    const next = await updateAdvisorWorkspace(
      requireToken(),
      contact.id,
      turn.revision,
      turn.action,
    )
    if (!alive.current) return
    scrollOnUpdate.current = true
    applyState(next)
    setPending(null)
    setDraft('')
  }

  async function send() {
    const question = draft.trim()
    if (!question || !state?.report?.brief || !selection || pending) return
    await run(async () => {
      const request = new AbortController()
      controller.current = request
      try {
        const current = await getAdvisorWorkspace(requireToken(), contact.id)
        if (!alive.current || request.signal.aborted) return
        if (
          current.revision !== state.revision ||
          current.report?.id !== state.report?.id ||
          !current.report
        ) {
          applyState(current)
          throw new Error('关联报告或记忆已更新，请确认后再发送。')
        }
        const provider = await resolveSelection(selection)
        if (!provider) throw new Error('所选模型不可用，请检查模型配置。')
        if (request.signal.aborted) return
        const result = await requestAdvisorTurn(
          provider,
          current,
          question,
          request.signal,
          contact.id,
        )
        if (!alive.current || request.signal.aborted) return
        const turn = {
          revision: current.revision,
          action: {
            kind: 'turn' as const,
            chatId: current.chatId,
            id: crypto.randomUUID(),
            question,
            ...result,
          },
        }
        setPending(turn)
        await persistTurn(turn)
      } finally {
        controller.current = null
      }
    })
  }

  async function upload(file: File) {
    if (!state || pending) return
    setSource(null)
    await run(async () => {
      if (!/\.(?:txt|md|markdown|json)$/i.test(file.name) || file.size > 512_000) {
        throw new Error('请选择 500 KB 以内的 TXT、Markdown 或 Relation 报告 JSON。')
      }
      let content
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      } catch {
        throw new Error('文件不是有效的 UTF-8 报告，请重新另存为 UTF-8。')
      }
      if (!content.trim()) throw new Error('报告文件为空。')
      if (alive.current)
        setSource({
          kind: 'upload',
          title: file.name.slice(0, 240),
          format: /\.json$/i.test(file.name) ? 'json' : 'text',
          content,
        })
    })
  }

  async function mergeReport() {
    if (!state || !source || !selection || pending) return
    await run(async () => {
      const request = new AbortController()
      controller.current = request
      setMerging(true)
      try {
        const token = requireToken()
        const prepared = await prepareAdvisorReport(token, contact.id, state.revision, source)
        if (request.signal.aborted) return
        const provider = await resolveSelection(selection)
        if (!provider) throw new Error('请先配置可用的顾问模型。')
        if (request.signal.aborted) return
        if (source.kind === 'report' && prepared.report.id !== source.reportId)
          throw new Error('报告归属已变化，请重新选择。')
        const fingerprint = JSON.stringify([
          prepared.fingerprint,
          provider.config.providerId,
          provider.model,
        ])
        const result =
          pendingFusion.current?.fingerprint === fingerprint
            ? pendingFusion.current.result
            : await requestReportFusion(provider, state, prepared, contact.id, request.signal)
        pendingFusion.current = { fingerprint, result }
        if (request.signal.aborted) return
        const next = await updateAdvisorWorkspace(token, contact.id, state.revision, {
          kind: 'merge',
          source,
          fingerprint: prepared.fingerprint,
          ...result,
        })
        pendingFusion.current = null
        if (alive.current) {
          applyState(next)
          setSource(null)
          setReportOpen(false)
        }
      } finally {
        controller.current = null
        if (alive.current) setMerging(false)
      }
    })
  }

  async function changeChat(action: Extract<AdvisorAction, { kind: 'newChat' | 'openChat' }>) {
    if (await mutate(action)) {
      scrollOnUpdate.current = true
      setDraft('')
      setFeedback(null)
    }
  }

  async function loadEarlier() {
    if (before === null) return
    await run(async () => {
      const page = await getAdvisorWorkspace(requireToken(), contact.id, before)
      if (!alive.current) return
      if (page.revision !== state?.revision || page.chatId !== state.chatId)
        throw new Error('对话已更新，请重新加载。')
      scrollOnUpdate.current = false
      setOlder((current) => [...page.messages, ...current])
      setBefore(page.before)
    })
  }

  if (!state)
    return (
      <p role={loadError ? 'alert' : 'status'} className="text-sm text-ink-muted">
        {loadError || '正在读取本机顾问对话…'}
      </p>
    )

  const modelPicker = (
    <ModelSelect
      options={options}
      selection={selection}
      disabled={busy || modelSaving || Boolean(pending)}
      hint="仅用于沟通顾问"
      onChange={(next) => {
        setSelection(next)
        setModelSaving(true)
        void setFeatureDefault('advisor', next)
          .catch(() => setError('当前模型已选中，但无法保存为顾问默认模型。'))
          .finally(() => setModelSaving(false))
      }}
    />
  )
  const lockedControls = busy || Boolean(pending)
  const canChat = Boolean(state.report?.brief)
  return (
    <section aria-label="顾问对话" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <ContactAvatar
            name={contact.displayName}
            avatarUrl={contact.avatarUrl}
            size="lg"
            showPlatformBadge
            platform={contact.source}
            isGroup={contact.kind === 'group'}
          />
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold text-ink">{contact.displayName}</h2>
            <p className="truncate text-xs text-ink-muted">
              {state.initializedAt ? '记忆已建立' : state.report ? '可融合更新记忆' : '待建立记忆'}
              {state.report ? ` · ${state.report.title}` : ''}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {state.report?.id ? (
            <Link
              className="self-center text-sm text-accent underline underline-offset-2"
              to={`${routes.contactDetail(contact.id)}?tab=reports&report=${encodeURIComponent(state.report.id)}`}
            >
              查看报告
            </Link>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || Boolean(pending)}
            onClick={() => setReportOpen(true)}
          >
            {state.report ? '融合报告' : '关联报告'}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || Boolean(pending)}
            onClick={() => setMemoryOpen(true)}
          >
            顾问记忆
          </Button>
        </div>
      </div>
      {canChat || state.messages.length || state.chats.length > 1 ? (
        <div className="flex items-center justify-between gap-3">
          <Select
            aria-label="历史对话"
            className="h-auto min-w-0 max-w-sm truncate px-3 py-2 text-sm"
            value={state.chatId}
            disabled={lockedControls}
            onChange={(event) => void changeChat({ kind: 'openChat', chatId: event.target.value })}
          >
            {state.chats.map((chat) => (
              <option key={chat.id} value={chat.id}>
                {chat.title}
                {chat.at ? ` · ${timestamp.format(chat.at)}` : ''}
              </option>
            ))}
          </Select>
          <Button
            variant="secondary"
            size="sm"
            disabled={lockedControls || !state.messages.length}
            onClick={() => void changeChat({ kind: 'newChat' })}
          >
            新建对话
          </Button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {!canChat ? (
        <p className="rounded-lg bg-surface-muted px-4 py-3 text-sm text-ink-muted">
          {state.report
            ? '记忆已清空。请点击「融合报告」，用当前报告或新报告重新建立记忆。'
            : '请选择或上传这位联系人的关系分析报告。确认后，顾问会提取人物特点、关系阶段和沟通需求。'}
        </p>
      ) : null}
      <div
        ref={transcript}
        className="surface-plain max-h-[46vh] space-y-4 overflow-y-auto rounded-xl p-3 empty:hidden sm:p-5"
        aria-label="对话记录"
      >
        {before !== null ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void loadEarlier()}>
            查看更早的对话
          </Button>
        ) : null}
        {[...older, ...state.messages].map((message) => (
          <article
            key={message.id}
            className={`max-w-[92%] px-4 py-3 ${message.role === 'user' ? 'ml-auto w-fit rounded-lg bg-accent-soft' : 'border-l-2 border-accent-line'}`}
          >
            <p className="text-xs text-ink-muted">
              {message.role === 'user' ? '你' : '沟通顾问'} · {timestamp.format(message.at)}
            </p>
            <p className="mt-1 whitespace-pre-wrap break-words text-[15px] leading-7 text-ink">
              {message.text}
            </p>
            {canChat ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || Boolean(pending)}
                onClick={() => {
                  const quote = message.text
                    .slice(0, 450)
                    .split('\n')
                    .map((line) => `> ${line}`)
                    .join('\n')
                  setDraft((current) =>
                    `${current ? `${current}\n\n` : ''}引用${message.role === 'user' ? '我' : '顾问'}此前的说法：\n${quote}\n\n`.slice(
                      0,
                      4000,
                    ),
                  )
                  input.current?.focus()
                }}
              >
                引用
              </Button>
            ) : null}
            {message.role === 'assistant' ? (
              <div className="mt-1 flex gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || Boolean(pending)}
                  onClick={() =>
                    setFeedback({
                      turnId: message.turnId,
                      helpful: true,
                      note: message.feedback?.note ?? '',
                    })
                  }
                >
                  {message.feedback?.helpful === true ? '已标记有帮助' : '有帮助'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || Boolean(pending)}
                  onClick={() =>
                    setFeedback({
                      turnId: message.turnId,
                      helpful: false,
                      note: message.feedback?.note ?? '',
                    })
                  }
                >
                  {message.feedback?.helpful === false ? '已标记没有帮助' : '没有帮助'}
                </Button>
              </div>
            ) : null}
          </article>
        ))}
      </div>
      {pending ? (
        <div className="space-y-2 rounded-lg border border-line p-3">
          <p className="text-sm">回复已生成，尚未保存。</p>
          <p className="whitespace-pre-wrap text-sm text-ink-soft">{pending.action.answer}</p>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void run(() => persistTurn(pending))}
          >
            重试保存
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                applyState(await getAdvisorWorkspace(requireToken(), contact.id))
                setPending(null)
              })
            }
          >
            放弃未保存回复并重新加载
          </Button>
        </div>
      ) : null}
      {canChat ? (
        <form
          className="glass composer sticky bottom-24 z-20 space-y-3 rounded-xl p-3 sm:p-4 lg:bottom-6"
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
        >
          {!state.messages.length ? (
            <div className="flex flex-wrap gap-2">
              {shortcuts.map((item) => (
                <Button
                  key={item}
                  size="sm"
                  variant="secondary"
                  type="button"
                  disabled={busy || Boolean(pending)}
                  onClick={() => {
                    setDraft(item)
                    input.current?.focus()
                  }}
                >
                  {item}
                </Button>
              ))}
            </div>
          ) : null}
          <Textarea
            ref={input}
            aria-label="你的问题"
            placeholder="问一个问题，或告诉顾问最近发生了什么"
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (!busy && !modelSaving) void send()
              }
            }}
            rows={3}
            maxLength={4000}
            value={draft}
            disabled={busy || Boolean(pending)}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 w-full sm:min-w-48 sm:flex-1 max-w-sm">{modelPicker}</div>
            <Button
              type="submit"
              className="min-w-24 rounded-full"
              aria-busy={busy}
              variant="primary"
              disabled={!draft.trim() || !selection || busy || modelSaving || Boolean(pending)}
            >
              {busy ? '处理中…' : '发送'}
            </Button>
          </div>
          {loaded && !options.length ? (
            <Link className="text-sm text-accent underline" to={routes.settings}>
              前往设置配置顾问模型
            </Link>
          ) : null}
          <p className="text-xs text-ink-muted">
            发送会将问题、报告摘要及相关顾问记忆交给所选模型。对话保存在本机。
          </p>
        </form>
      ) : null}
      {legacy.length ? (
        <details className="border-t border-line pt-3">
          <summary className="cursor-pointer text-sm text-ink-muted">
            旧咨询记录（{legacy.length}）
          </summary>
          {legacy.map((session) => (
            <details key={session.id} className="mt-2 rounded-lg bg-surface-muted p-3">
              <summary className="cursor-pointer text-sm">
                {session.problem} · {timestamp.format(session.createdAt)}
              </summary>
              {session.otherMessage ? (
                <p className="mt-2 whitespace-pre-wrap text-sm">来信：{session.otherMessage}</p>
              ) : null}
              {session.intent ? (
                <p className="mt-2 whitespace-pre-wrap text-sm">沟通意图：{session.intent}</p>
              ) : null}
              {session.messages.map((message) => (
                <div key={message.id} className="mt-2 whitespace-pre-wrap text-sm">
                  {message.role === 'user' ? '你' : '沟通顾问'}：{message.text}
                  {message.replies?.map((reply, index) => (
                    <p key={index} className="text-ink-soft">
                      {reply.text}
                    </p>
                  ))}
                </div>
              ))}
              {session.feedback.note ||
              session.feedback.reaction ||
              session.feedback.helpful !== null ? (
                <p className="mt-2 whitespace-pre-wrap text-sm">
                  反馈：
                  {session.feedback.helpful === null
                    ? ''
                    : session.feedback.helpful
                      ? '有帮助。'
                      : '没有帮助。'}
                  {session.feedback.reaction} {session.feedback.note}
                </p>
              ) : null}
            </details>
          ))}
        </details>
      ) : null}

      <Dialog
        open={reportOpen}
        onClose={() => {
          if (!busy) {
            setReportOpen(false)
            setSource(null)
          }
        }}
        title={state.report ? '融合更新记忆' : '建立初始记忆'}
        description={`仅用于「${contact.displayName}」。确认后，所选顾问模型会读取报告资料与已有记忆，整理当前关系和历史变化。`}
      >
        <div className="space-y-3">
          {error || reportError ? (
            <p role="alert" className="text-sm text-danger">
              {error || reportError}
            </p>
          ) : null}
          <Select
            label="关系报告"
            disabled={busy}
            value={source?.kind === 'report' ? source.reportId : (source?.kind ?? '')}
            onChange={(event) => {
              const value = event.target.value
              setSource(
                value === 'current'
                  ? { kind: 'current' }
                  : value
                    ? { kind: 'report', reportId: value }
                    : null,
              )
            }}
          >
            <option value="">请选择报告</option>
            {state.report ? (
              <option value="current">重新融合当前报告 · {state.report.title}</option>
            ) : null}
            {source?.kind === 'upload' ? (
              <option value="upload">已上传 · {source.title}</option>
            ) : null}
            {reports
              .filter((report) => report.id !== state.report?.id)
              .map((report) => (
                <option key={report.id} value={report.id}>
                  {report.title} · {timestamp.format(new Date(report.createdAt))}
                </option>
              ))}
          </Select>
          <label className="block text-sm">
            或上传报告文件
            <input
              className="mt-1 block w-full text-sm"
              type="file"
              accept=".txt,.md,.markdown,.json"
              disabled={busy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0]
                event.currentTarget.value = ''
                if (file) void upload(file)
              }}
            />
          </label>
          <p className="text-xs text-ink-muted">
            支持 UTF-8 的 TXT、Markdown 和 Relation 报告
            JSON。请核对报告归属，纯文本会完整发送给所选模型。
          </p>
          {modelPicker}
          {loaded && !options.length ? (
            <Link to={routes.settings} className="text-sm text-accent underline">
              前往模型设置
            </Link>
          ) : null}
          <Button
            variant="primary"
            disabled={busy || modelSaving || !source || !selection}
            onClick={() => void mergeReport()}
          >
            {merging ? '正在整理记忆…' : state.report ? '确认融合更新' : '确认导入并建立记忆'}
          </Button>
        </div>
      </Dialog>
      <AdvisorMemoryDialog
        open={memoryOpen}
        onClose={() => setMemoryOpen(false)}
        entries={state.entries}
        report={state.report}
        summary={state.summary}
        digest={state.digest}
        busy={busy}
        error={error}
        onChange={mutate}
        onReport={() => {
          setMemoryOpen(false)
          setReportOpen(true)
        }}
      />
      <Dialog open={Boolean(feedback)} onClose={() => setFeedback(null)} title="记录建议反馈">
        {feedback ? (
          <div className="space-y-3">
            {error ? (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            ) : null}
            <Textarea
              label="实际效果（可选）"
              rows={3}
              maxLength={1000}
              value={feedback.note}
              onChange={(event) => setFeedback({ ...feedback, note: event.target.value })}
            />
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                void mutate({ kind: 'feedback', id: crypto.randomUUID(), ...feedback }).then(
                  (saved) => {
                    if (saved) setFeedback(null)
                  },
                )
              }
            >
              {feedback.helpful ? '保存有帮助的反馈' : '保存没有帮助的反馈'}
            </Button>
          </div>
        ) : null}
      </Dialog>
    </section>
  )
}
