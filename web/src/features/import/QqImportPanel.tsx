import { create } from 'zustand'
import { active, beginTask, findTask, useTasks } from '@/features/tasks/tasks'
import { retryLocal } from '@/lib/retry'
import { useRef } from 'react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'

import { contactAnalysisLink, routes } from '@/constants/navigation'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { PageHeader } from '@/components/common/PageHeader'
import { Badge } from '@/components/ui/Badge'
import { Button, linkButtonClass } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Icon } from '@/components/ui/Icon'
import { Input } from '@/components/ui/Input'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { Tabs, type TabItem } from '@/components/ui/Tabs'
import { ImportMediaModeSelect, type ImportMediaMode } from '@/features/media/MediaOptions'
import { describeMediaCounts, extractQqMedia, registerMedia } from '@/features/media/extract'
import { markSourcePresence } from '@/features/contacts/source-presence'
import {
  detectQqClient,
  maskUin,
  importQqPayload,
  listQqSessions,
  qqDiagnostic,
  readQqPayload,
  signQqAvatarUrls,
  type QqClientStatus,
  qqBatches,
  qqImportPages,
  type QqSession,
  type QqSessions,
} from './qq'

const PREVIEW_LIMIT = 200

type SessionFilter = 'all' | 'friend' | 'group'

const sessionFilterItems: ReadonlyArray<TabItem<SessionFilter>> = [
  { value: 'all', label: '全部' },
  { value: 'friend', label: '好友' },
  { value: 'group', label: '群聊' },
]

const clientLabels: Record<QqClientStatus['client'], string> = {
  verified: '已识别正在运行的官方 QQNT',
  'not-running': '请先打开并登录官方 QQ。',
  unverified: '发现 QQ 进程，但无法验证为受支持的官方 QQNT。',
  unavailable: '当前无法检查 QQ 客户端。',
  unsupported: 'QQ 读取仅支持 Windows。',
}

const kindLabels: Record<string, string> = {
  text: '文本',
  image: '图片',
  voice: '语音',
  video: '视频',
  file: '文件',
  emoji: '表情',
  sticker: '表情',
  other: '其他',
}

interface PreviewItem {
  key: string
  sender: string
  isSelf: boolean
  kind: string
  content: string
  sentAt: string
}

interface PreviewState {
  sessionId: string
  displayName: string
  avatarUrl: string | null
  isGroup: boolean
  items: PreviewItem[]
}

interface ImportProgress {
  total: number
  read: number
  saved: number
  duplicates: number
  failed: number
  sessions: number
  done: number
  current: string | null
}

interface ImportResult {
  reportLink?: string
  partial?: boolean
  sessions: number
  saved: number
  duplicates: number
  failed: number
  range: string
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function formatTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '暂无消息'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '暂无消息'
  const pad = (unit: number) => String(unit).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return '本机 QQ 请求超时，请稍后重新检测。'
  if (error instanceof TypeError && error.message === 'Failed to fetch')
    return '无法访问本机助手，请检查 Bridge 连接和页面来源。'
  const raw = error instanceof Error && error.message ? error.message : fallback
  // 错误提示脱敏：不向界面暴露完整 QQ 号与本地数据目录。
  return raw
    .replace(/qq:\d{5,20}:/g, 'qq:***:')
    .replace(/[A-Za-z]:\\[^\s"']+/g, '本地数据目录')
    .replace(/\b\d{5,20}\b/g, '***')
}

/** 受控调试开关：仅在 URL 带 ?qqdebug=1 或本机显式写入 localStorage 时显示技术信息。 */
function debugEnabled(): boolean {
  if (typeof window === 'undefined') return false
  if (new URLSearchParams(window.location.search).get('qqdebug') === '1') return true
  return window.localStorage.getItem('relation.qq.debug') === '1'
}

function toPreview(message: Record<string, unknown>, index: number): PreviewItem {
  return {
    key: `${textOf(message.externalId) || 'msg'}-${index}`,
    sender: textOf(message.senderName) || '未知成员',
    isSelf: message.senderIsSelf === true,
    kind: textOf(message.kind) || 'text',
    content: textOf(message.content),
    sentAt: textOf(message.sentAt),
  }
}

// 断开意图跨页保留，不保存 UIN，重新连接始终重新检测本机 QQ。
const useQqDisconnected = create<boolean>(() => false)

export function QqImportPanel({ token }: { token: string | null }) {
  const navigate = useNavigate()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const disconnected = useQqDisconnected()
  const busyTask = useTasks((state) => state.items.some((t) => t.key === 'qq-import' && active(t)))
  const connection = useRef<AbortController | null>(null)
  const previewRequest = useRef<AbortController | null>(null)
  const previousAccount = useRef<string | undefined>(undefined)
  const lastSessions = useRef('')
  const [sessionNote, setSessionNote] = useState('')
  const [revision, setRevision] = useState(0)
  const [status, setStatus] = useState<QqClientStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [data, setData] = useState<QqSessions | null>(null)
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState<string | null>(null)

  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<SessionFilter>('all')
  const [selected, setSelected] = useState<string[]>([])
  const [startText, setStartText] = useState('')
  const [endText, setEndText] = useState('')

  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  const [mediaMode, setMediaMode] = useState<ImportMediaMode>('text')
  const [mediaProgress, setMediaProgress] = useState<{
    done: number
    total: number
    current: string | null
  } | null>(null)
  const [mediaSummary, setMediaSummary] = useState<string | null>(null)

  const account =
    !disconnected && status?.client === 'verified' && status.login !== 'not-logged-in'
      ? status.account
      : null
  function disconnect() {
    connection.current?.abort()
    previewRequest.current?.abort()
    useQqDisconnected.setState(true, true)
  }
  function reconnect() {
    if (disconnected) useQqDisconnected.setState(false, true)
    else setRevision((value) => value + 1)
  }
  const allTime = !startText && !endText
  const debug = useMemo(() => debugEnabled(), [])

  useEffect(() => {
    const controller = new AbortController()
    connection.current = controller
    function clearAccount() {
      setData(null)
      setSelected([])
      setQuery('')
      setFilter('all')
      setStartText('')
      setEndText('')
      setResult(null)
      setProgress(null)
      setMediaSummary(null)
      setMediaProgress(null)
      setImportError(null)
      lastSessions.current = ''
      previousAccount.current = undefined
    }
    const run = async () => {
      await Promise.resolve()
      if (controller.signal.aborted) return
      setPreview(null)
      setPreviewing(false)
      setSessionNote('')
      setStatusError(null)
      setSessionsError(null)
      if (!token || disconnected) {
        clearAccount()
        setStatus(null)
        setSessionsLoading(false)
        return
      }
      setSessionsLoading(true)
      try {
        const next = await detectQqClient(token, controller.signal)
        if (controller.signal.aborted) return
        const switched = !!previousAccount.current && previousAccount.current !== next.account?.uin
        setStatus(next)
        if (!next.account || next.client !== 'verified' || next.login === 'not-logged-in') {
          clearAccount()
          setSessionsLoading(false)
          return
        }
        if (switched) {
          clearAccount()
          setSessionNote('QQ 账号已切换，正在读取新账号的会话。')
        }
        previousAccount.current = next.account.uin
        try {
          const sessions = await listQqSessions(token, controller.signal, {
            account: next.account.uin,
          })
          if (sessions.account.uin !== next.account.uin)
            throw new Error('QQ 账号已变化，请重新检测')
          // 本机助手返回的头像仍是含完整 QQ 号的旧地址，渲染前统一换成不透明令牌地址。
          const signed = await signQqAvatarUrls(token, sessions.sessions)
          if (controller.signal.aborted) return
          const confirmed = await detectQqClient(token, controller.signal)
          if (controller.signal.aborted) return
          if (
            confirmed.client !== 'verified' ||
            confirmed.login === 'not-logged-in' ||
            confirmed.account?.uin !== next.account.uin
          )
            throw new Error('读取期间 QQ 账号发生变化，请重新连接。')
          const ids = new Set(signed.map((s) => s.id))
          setSelected((old) => old.filter((id) => ids.has(id)))
          const summary = JSON.stringify(sessions.sessions)
          const missingAvatar = signed.some(
            (s, i) => sessions.sessions[i]?.avatarUrl && !s.avatarUrl,
          )
          if (missingAvatar) setSessionNote('部分头像暂时不可用，请重新检测 QQ。')
          else if (switched) setSessionNote('已切换 QQ 账号，已读取 ' + signed.length + ' 个会话')
          else if (revision)
            setSessionNote(
              lastSessions.current === summary ? '会话没有变化' : `已刷新 ${signed.length} 个会话`,
            )
          lastSessions.current = summary
          try {
            await markSourcePresence(
              token,
              'qq',
              sessions.account.uin,
              sessions.sessions.map((session) => session.externalId),
            )
          } catch {
            // 标记失败不影响本次读取。
          }
          if (controller.signal.aborted) return
          setData((old) => {
            const existing = new Map(
              old?.account.uin === sessions.account.uin ? old.sessions.map((s) => [s.id, s]) : [],
            )
            return {
              ...sessions,
              sessions: signed.map((s) => ({
                ...s,
                avatarUrl: s.avatarUrl || existing.get(s.id)?.avatarUrl,
              })),
            }
          })
        } catch (error) {
          if (controller.signal.aborted) return
          clearAccount()
          setStatus(null)
          setSessionNote('')
          setSessionsError(errorText(error, '读取 QQ 会话失败。'))
        } finally {
          if (!controller.signal.aborted) setSessionsLoading(false)
        }
      } catch (error) {
        if (controller.signal.aborted) return
        clearAccount()
        setStatus(null)
        setStatusError(errorText(error, '无法检查本机 QQ。'))
        setSessionsLoading(false)
      }
    }
    void run()
    const onVisible = () => {
      if (!disconnected && document.visibilityState === 'visible' && !findTask('qq-import'))
        setRevision((value) => value + 1)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      controller.abort()
      previewRequest.current?.abort()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [token, revision, disconnected])

  const range = useMemo(() => {
    const start = startText ? new Date(startText) : null
    const end = endText
      ? new Date(new Date(endText).getTime() + (endText.length === 16 ? 59999 : 999))
      : null
    return {
      start: start && !Number.isNaN(start.getTime()) ? start.toISOString() : undefined,
      end: end && !Number.isNaN(end.getTime()) ? end.toISOString() : undefined,
    }
  }, [startText, endText])

  const allSessions = useMemo(
    () => (data?.account.uin === account?.uin ? (data?.sessions ?? []) : []),
    [data, account],
  )
  const visibleSessions = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return allSessions.filter((session) => {
      if (filter === 'friend' && session.kind !== 'friend') return false
      if (filter === 'group' && session.kind !== 'group') return false
      if (!keyword) return true
      return session.displayName.toLowerCase().includes(keyword)
    })
  }, [allSessions, filter, query])

  const selectable = visibleSessions.filter((session) => session.messageCount > 0)
  const allSelected =
    selectable.length > 0 && selectable.every((session) => selected.includes(session.id))

  function toggle(sessionId: string) {
    setSelected((current) =>
      current.includes(sessionId)
        ? current.filter((item) => item !== sessionId)
        : [...current, sessionId],
    )
  }

  function toggleAll() {
    if (allSelected) {
      const ids = new Set(selectable.map((session) => session.id))
      setSelected((current) => current.filter((item) => !ids.has(item)))
      return
    }
    setSelected((current) => [...new Set([...current, ...selectable.map((session) => session.id)])])
  }

  async function handlePreview(session: QqSession) {
    if (!token || !account || sessionsLoading || disconnected) return
    setPreviewing(true)
    setImportError(null)
    const controller = new AbortController()
    previewRequest.current = controller
    try {
      const payload = await readQqPayload(token, controller.signal, {
        account: account.uin,
        sessions: [session.id],
        start: range.start,
        end: range.end,
        limit: PREVIEW_LIMIT,
      })
      if (controller.signal.aborted || previousAccount.current !== account.uin) return
      setPreview({
        sessionId: session.id,
        displayName: session.displayName,
        avatarUrl: session.avatarUrl ?? null,
        isGroup: session.kind === 'group',
        items: payload.messages.map((message, index) => toPreview(message, index)),
      })
    } catch (error) {
      if (!controller.signal.aborted) setImportError(errorText(error, '预览 QQ 消息失败。'))
    } finally {
      if (previewRequest.current === controller) setPreviewing(false)
    }
  }

  async function handleImport(analyze = false) {
    if (importing || sessionsLoading) return
    if (!token || !account || sessionsError || statusError) {
      setImportError('请先识别当前 QQ 账号。')
      return
    }
    const targets = allSessions.filter(
      (session) => selected.includes(session.id) && session.messageCount > 0,
    )
    if (targets.length === 0) {
      setImportError('请先选择至少一个包含消息的会话。')
      return
    }
    const controller = new AbortController()
    const task = beginTask({
      key: 'qq-import',
      kind: 'QQ 导入',
      stage: '核对当前账号',
      platform: 'qq',
      path: '/import',
      name: targets.length === 1 ? targets[0]!.displayName : targets.length + ' 个会话',
      stop: () => {
        controller.abort()
        task?.patch({ control: 'stopping' })
      },
    })
    if (!task) {
      setImportError('已有 QQ 导入任务，请在任务中心查看。')
      return
    }
    const { signal } = controller
    task.bind(signal)
    const counters: ImportProgress = {
      total: 0,
      read: 0,
      saved: 0,
      duplicates: 0,
      failed: 0,
      sessions: targets.length,
      done: 0,
      current: targets[0]?.displayName ?? null,
    }
    setImporting(true)
    setImportError(null)
    setResult(null)
    setMediaSummary(null)
    setMediaProgress(null)
    setProgress({ ...counters })
    const failedSessions = new Set<string>()
    let completed = 0
    let issue: unknown
    try {
      const live = await retryLocal(() => detectQqClient(token, signal), signal)
      if (
        live.client !== 'verified' ||
        live.login === 'not-logged-in' ||
        live.account?.uin !== account.uin
      )
        throw new Error('当前 QQ 账号已变化或未登录，请重新检测。')
      task.patch({ stage: '读取并保存消息' })
      let analysisTarget: { id: string; contactId: string } | undefined
      for await (const { payload, sessions, groups, next } of qqImportPages(
        token,
        controller.signal,
        account.uin,
        targets,
        range,
        allTime && !analyze,
      )) {
        counters.total += payload.messages.length
        counters.read += payload.messages.length
        const contactById = new Map(payload.contacts.map((item) => [textOf(item.externalId), item]))
        const conversationById = new Map(
          payload.conversations.map((item) => [textOf(item.externalId), item]),
        )
        for (const session of sessions) {
          signal.throwIfAborted()
          counters.current = session.displayName
          setProgress({ ...counters })
          const messages = groups.get(session.id) ?? []
          const contact = contactById.get(session.id)
          const conversation = conversationById.get(session.id)
          try {
            if (!contact || !conversation) throw new Error('所选会话已不可用，请刷新会话列表。')
            // Zero messages still refresh the profile. Persist each chunk before advancing.
            for (let i = 0; i < Math.max(1, messages.length); i += 1000) {
              const batch = await importQqPayload(
                token,
                {
                  account: payload.account,
                  contacts: [contact],
                  conversations: [conversation],
                  messages: messages.slice(i, i + 1000),
                },
                signal,
              )
              counters.saved += batch.messages.imported
              counters.duplicates += batch.messages.duplicates
              counters.failed += batch.messages.failed
              if (batch.messages.failed) failedSessions.add(session.id)
              if (targets.length === 1) analysisTarget = batch.conversations.items?.[0]
              task.patch({
                progress:
                  session.displayName +
                  ' · 已核对 ' +
                  (counters.saved + counters.duplicates) +
                  ' 条 · 新增 ' +
                  counters.saved +
                  ' 条',
              })
              setProgress({ ...counters })
              signal.throwIfAborted()
            }
          } catch (error) {
            signal.throwIfAborted()
            issue = error
            counters.failed++
            failedSessions.add(session.id)
            setImportError(`${session.displayName}：${errorText(error, '导入失败')}`)
          }
          if (failedSessions.has(session.id)) next.delete(session.id)
          if (!next.has(session.id)) {
            counters.done++
            if (!failedSessions.has(session.id)) completed++
          }
          setProgress({ ...counters })
        }
      }
      signal.throwIfAborted()
      const { saved, duplicates, failed } = counters
      const sessionFailed = failedSessions.size
      setResult({
        partial: !!failed || !!sessionFailed,
        reportLink:
          analysisTarget && !failed && !sessionFailed
            ? contactAnalysisLink(analysisTarget.contactId, {
                conversationId: analysisTarget.id,
                start: range.start,
                end: range.end,
              })
            : undefined,
        sessions: completed,
        saved,
        duplicates,
        failed,
        range: allTime ? '全部时间' : `${startText || '最早'} 至 ${endText || '现在'}`,
      })

      if (mediaMode === 'media') {
        task.patch({ stage: '提取并关联媒体' })
        setMediaProgress({
          done: 0,
          total: targets.length,
          current: targets[0]?.displayName ?? null,
        })
        try {
          let linked = 0
          let unmatched = 0
          let processed = 0
          let counts: Awaited<ReturnType<typeof extractQqMedia>>['counts'] | undefined
          for (const batch of qqBatches(targets)) {
            const ids = batch.map((session) => session.id)
            setMediaProgress({
              done: processed,
              total: targets.length,
              current: batch[0]!.displayName,
            })
            const outcome = await extractQqMedia(token, {
              sessions: ids,
              account: account.uin,
              start: range.start,
              end: range.end,
              signal: controller.signal,
            })
            if (!counts) counts = { ...outcome.counts }
            else
              for (const key of Object.keys(counts) as Array<keyof typeof counts>)
                counts[key] += outcome.counts[key]
            for (const [contactExternalId, items] of Object.entries(outcome.groups ?? {})) {
              signal.throwIfAborted()
              if (!ids.includes(contactExternalId)) throw new Error('QQ 媒体与所选会话不一致。')
              try {
                const registered = await registerMedia({
                  token,
                  source: 'qq',
                  contactExternalId,
                  items,
                })
                linked += registered.linked
                unmatched += registered.unmatched
              } catch {
                issue = new Error('部分媒体未能关联')
                unmatched += items.length
              }
            }
            processed += batch.length
          }
          if (unmatched || counts?.failed || counts?.encrypted || counts?.missing)
            issue ??= new Error('部分媒体不可用或未关联，已保存可读取的消息。')
          setMediaProgress({ done: targets.length, total: targets.length, current: null })
          setMediaSummary(
            `媒体提取完成：${describeMediaCounts(counts!)} · 关联消息 ${linked} 条${
              unmatched > 0 ? ` · 未能关联 ${unmatched} 条` : ''
            }`,
          )
        } catch (error) {
          signal.throwIfAborted()
          issue = error
          setMediaProgress(null)
          setImportError(errorText(error, 'QQ 媒体提取失败'))
        }
      }
      signal.throwIfAborted()
      const incomplete =
        !!issue ||
        !!failed ||
        !!sessionFailed ||
        completed !== targets.length ||
        saved + duplicates !== counters.read
      if (incomplete) setResult((prev) => (prev ? { ...prev, partial: true } : prev))
      task.finish(
        incomplete ? (completed || saved || duplicates ? 'partial' : 'failed') : 'completed',
        {
          stage: '已核对 ' + completed + ' / ' + targets.length + ' 个会话',
          detail:
            '新增 ' +
            saved +
            ' 条 · 重复 ' +
            duplicates +
            ' 条' +
            (incomplete ? ' · ' + errorText(issue, '部分会话未完成，请重新核对') : ''),
          path: incomplete ? '/import' : '/contacts',
        },
        issue,
      )
      setSelected([...failedSessions])
      if (
        mounted.current &&
        !incomplete &&
        analyze &&
        analysisTarget &&
        !failed &&
        !sessionFailed
      ) {
        void navigate(
          contactAnalysisLink(analysisTarget.contactId, {
            conversationId: analysisTarget.id,
            start: range.start,
            end: range.end,
          }),
        )
      }
    } catch (error) {
      if (counters.saved || counters.duplicates) {
        setResult({
          partial: true,
          sessions: completed,
          saved: counters.saved,
          duplicates: counters.duplicates,
          failed: counters.failed,
          range: allTime ? '全部时间' : `${startText || '最早'} 至 ${endText || '现在'}`,
        })
      }
      const detail = signal.aborted
        ? '已取消，已保存消息将自动去重。'
        : errorText(error, '读取或导入 QQ 数据失败。')
      task.finish(
        signal.aborted ? 'cancelled' : counters.saved || counters.duplicates ? 'partial' : 'failed',
        { detail },
        error,
      )
      setImportError(detail)
    } finally {
      setImporting(false)
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="导入"
        title="导入 QQ 聊天记录"
        actions={
          <Link
            to={`${routes.analysis}?mode=manage`}
            className={linkButtonClass('secondary', 'md')}
          >
            文件分析
          </Link>
        }
        description="连接本机 QQ，勾选好友或群聊，预览后导入。"
        accent="sage"
      />

      {!token ? (
        <Card tone="muted" className="flex flex-wrap items-center gap-3 p-4">
          <Icon name="lock" size={17} className="text-accent" />
          <p className="text-[13px] text-ink-soft">
            无法连接本机 Relation 服务。请通过桌面 Relation 图标启动后重试。
          </p>
        </Card>
      ) : null}

      {/* QQ 连接 */}
      <section aria-label="QQ 连接" className="flex flex-col gap-3">
        <SectionHeading
          title="QQ 连接"
          description="只读读取本机已登录的官方 QQNT 数据，不修改 QQ。"
        />
        <div className="surface-plain flex min-w-0 flex-col gap-4 rounded-lg p-4 sm:p-5">
          {statusError ? (
            <p role="alert" className="flex items-start gap-1.5 text-[13px] text-danger">
              <Icon name="alert" size={15} className="mt-0.5" />
              {statusError}
            </p>
          ) : null}
          {disconnected ? (
            <p role="status" className="text-[13px] text-ink-muted">
              已断开 QQ 连接。切换 QQ 账号后，点击连接并读取会话。
            </p>
          ) : null}
          {token && !disconnected && !status && !statusError && !sessionsError ? (
            <p role="status" className="text-[13px] text-ink-muted">
              正在检查本机 QQ…
            </p>
          ) : null}
          {status ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {data && account && !sessionsLoading ? (
                  <Badge tone="success" dot>
                    QQ 已连接 · 会话可读
                  </Badge>
                ) : status.client === 'verified' ? (
                  <Badge tone="neutral">已检测到 QQNT</Badge>
                ) : status.client === 'not-running' ? (
                  <Badge tone="neutral">QQ 未运行</Badge>
                ) : (
                  <Badge tone="warn">QQ 未验证</Badge>
                )}
                {account ? (
                  <Badge tone="success" dot>
                    活动账号 · {maskUin(account.uin)}
                  </Badge>
                ) : null}
              </div>
              <p className="text-[12px] text-ink-muted">{clientLabels[status.client]}</p>
              {debug ? (
                <dl className="grid gap-2 text-[12px] text-ink-muted sm:grid-cols-2">
                  <div className="flex min-w-0 items-center gap-2 sm:col-span-2">
                    <dt className="shrink-0">检测阶段</dt>
                    <dd>{data ? 'QQ_CONNECTED' : (status.code ?? '未返回阶段')}</dd>
                  </div>
                </dl>
              ) : null}
              {status.client === 'verified' && (!account || status.login === 'not-logged-in') ? (
                <div className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn-soft/40 px-3 py-2 text-[12px] text-ink-soft">
                  <Icon name="alert" size={14} className="mt-0.5 text-warn" />
                  <span>
                    {qqDiagnostic(
                      status.login === 'not-logged-in'
                        ? 'QQ_NOT_LOGGED_IN'
                        : (status.code ??
                            (status.databaseCandidate
                              ? 'QQ_ACCOUNT_NOT_DETECTED'
                              : 'QQ_DATA_DIRECTORY_NOT_FOUND')),
                    )}
                  </span>
                </div>
              ) : null}
            </>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              disabled={!token || sessionsLoading || importing || busyTask || previewing}
              onClick={reconnect}
              leadingIcon="spark"
            >
              {sessionsLoading
                ? '正在核对账号…'
                : data && account
                  ? '刷新会话'
                  : disconnected
                    ? '连接并读取会话'
                    : '重新检测 QQ'}
            </Button>
            {!disconnected && (account || sessionsLoading) ? (
              <Button
                variant="ghost"
                size="md"
                disabled={importing || busyTask}
                onClick={disconnect}
              >
                断开连接
              </Button>
            ) : null}
            {account && data && !sessionsLoading ? (
              <Badge tone="success" dot>
                已读取 {data.counts.sessionsWithMessages ?? 0} 个有消息会话
                {data.counts.messages
                  ? ` · 共 ${data.counts.messages.toLocaleString('zh-CN')} 条消息`
                  : ''}
              </Badge>
            ) : null}
            {sessionNote && (
              <span role="status" className="text-sm text-ink-muted">
                {sessionNote}
              </span>
            )}
            {sessionsError ? (
              <span role="alert" className="text-[12px] text-danger">
                {sessionsError}
              </span>
            ) : null}
            {sessionsLoading && token ? (
              <span role="status" className="text-[12px] text-ink-muted">
                正在读取会话与真实头像，首次可能需要一两分钟…
              </span>
            ) : null}
          </div>
          <p className="text-[12px] text-ink-muted">
            {busyTask
              ? '请先停止 QQ 导入，再切换账号。'
              : '在 QQ 中换号后刷新会话，或先断开再连接。已导入的数据会保留。'}
          </p>
        </div>
      </section>

      {/* 会话选择 */}
      <section aria-label="选择会话" className="flex flex-col gap-3">
        <SectionHeading
          title="选择会话"
          description="仅显示好友与群聊，消息数来自本机 QQ 数据库。"
        />
        <div className="surface-plain flex min-w-0 flex-col gap-4 rounded-lg p-4 sm:p-5">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 basis-52 flex-1">
              <Input
                label="搜索"
                placeholder="按好友昵称或群名搜索"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                leadingIcon="search"
              />
            </div>
            <Tabs
              items={sessionFilterItems}
              value={filter}
              onChange={setFilter}
              label="会话分类"
              idPrefix="qq-session-filter"
            />
            <div className="flex items-center gap-2 text-[12px] text-ink-muted">
              <span>已选 {selected.length} 个</span>
              {selectable.length > 0 ? (
                <Button variant="ghost" size="sm" onClick={toggleAll}>
                  {allSelected ? '取消全选' : '全选当前筛选'}
                </Button>
              ) : null}
              {selected.length > 0 ? (
                <Button variant="ghost" size="sm" onClick={() => setSelected([])}>
                  清空
                </Button>
              ) : null}
            </div>
          </div>

          <div className="max-h-96 overflow-y-auto rounded-md border border-line">
            {sessionsLoading && !data ? (
              <p role="status" className="px-4 py-6 text-center text-[13px] text-ink-muted">
                正在读取 QQ 会话…
              </p>
            ) : visibleSessions.length === 0 ? (
              <p className="px-4 py-6 text-center text-[13px] text-ink-muted">
                {allSessions.length === 0 ? '识别 QQ 账号后在此选择会话' : '没有匹配的会话'}
              </p>
            ) : (
              <div className="option-group">
                <LiquidIndicator value={selected.join(',')} />
                <ul className="divide-y divide-line/70">
                  {visibleSessions.map((session) => {
                    const checked = selected.includes(session.id)
                    const disabled = sessionsLoading || session.messageCount === 0
                    return (
                      <li
                        key={session.id}
                        className="session-row flex items-center gap-3 px-3 py-2.5"
                      >
                        <input
                          type="checkbox"
                          id={`qq-session-${session.id}`}
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggle(session.id)}
                          className="size-4 accent-accent"
                        />
                        <ContactAvatar
                          name={session.displayName}
                          avatarUrl={session.avatarUrl}
                          platform="qq"
                          size="md"
                          isGroup={session.kind === 'group'}
                        />
                        <label
                          htmlFor={`qq-session-${session.id}`}
                          className="flex min-w-0 flex-1 flex-col"
                        >
                          <span className="flex items-center gap-2 text-[13px] font-medium text-ink">
                            <span className="truncate">{session.displayName}</span>
                            <Badge tone="outline">
                              {session.kind === 'group' ? '群聊' : '好友'}
                            </Badge>
                            {disabled ? <Badge tone="neutral">无消息</Badge> : null}
                          </span>
                          <span className="truncate text-[11px] text-ink-muted">
                            {session.messageCount.toLocaleString('zh-CN')} 条消息 · 最近{' '}
                            {formatTime(session.lastMessageAt)}
                            {session.groupId ? ` · 群号 ${session.groupId}` : ''}
                          </span>
                        </label>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={disabled || previewing}
                          onClick={() => void handlePreview(session)}
                        >
                          预览
                        </Button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-end gap-3 border-t border-line/70 pt-3">
            <Input
              type="datetime-local"
              label="开始时间"
              value={startText}
              onChange={(event) => setStartText(event.target.value)}
            />
            <Input
              type="datetime-local"
              label="结束时间"
              value={endText}
              onChange={(event) => setEndText(event.target.value)}
            />
            <Button
              variant="secondary"
              size="md"
              onClick={() => {
                setStartText('')
                setEndText('')
              }}
            >
              全部时间
            </Button>
            <span className="text-[12px] text-ink-muted">留空表示全部时间</span>
            {!allTime ? <Badge tone="accent">仅读取所选时间范围</Badge> : null}
          </div>
        </div>
      </section>

      {/* 预览 */}
      {preview ? (
        <section aria-label="聊天预览" className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <ContactAvatar
              name={preview.displayName}
              avatarUrl={preview.avatarUrl}
              platform="qq"
              size="md"
              isGroup={preview.isGroup}
            />
            <SectionHeading
              title={`预览：${preview.displayName}`}
              description={`真实读取的消息，最多展示 ${PREVIEW_LIMIT} 条。`}
            />
          </div>
          <div className="surface-plain max-h-96 overflow-auto rounded-lg">
            <table className="w-full min-w-[640px] border-collapse text-left">
              <caption className="sr-only">QQ 聊天记录预览</caption>
              <thead>
                <tr className="border-b border-line text-[11px] tracking-wide text-ink-muted uppercase">
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    时间
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    发送者
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    类型
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    内容
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {preview.items.map((message) => (
                  <tr key={message.key} className="align-top">
                    <td className="px-4 py-2 text-xs whitespace-nowrap text-ink-muted tabular-nums">
                      {formatTime(message.sentAt)}
                    </td>
                    <td className="px-4 py-2 text-[13px] whitespace-nowrap text-ink-soft">
                      {message.isSelf ? '我' : message.sender}
                    </td>
                    <td className="px-4 py-2">
                      <Badge tone={message.kind === 'text' ? 'neutral' : 'outline'}>
                        {kindLabels[message.kind] ?? message.kind}
                      </Badge>
                    </td>
                    <td className="px-4 py-2 text-[13px] text-ink-soft">
                      {message.kind === 'text' ? (
                        <span className="line-clamp-3 whitespace-pre-wrap">{message.content}</span>
                      ) : (
                        <span className="text-ink-muted">{message.content || '[非文本消息]'}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* 确认导入 */}
      <section aria-label="导入确认" className="flex flex-col gap-3">
        <SectionHeading title="确认导入" description="只导入选中的会话，重复消息自动跳过。" />
        <div className="surface-plain flex min-w-0 flex-col gap-4 rounded-lg p-4 sm:p-5">
          <ImportMediaModeSelect value={mediaMode} onChange={setMediaMode} disabled={importing} />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => void handleImport()}
              disabled={!token || sessionsLoading || !account || selected.length === 0 || importing}
              leadingIcon="upload"
            >
              {importing
                ? progress?.current
                  ? `正在导入：${progress.current}`
                  : '正在读取 QQ…'
                : `导入选中的 ${selected.length} 个会话`}
            </Button>
            {selected.length === 1 ? (
              <Button
                variant="secondary"
                onClick={() => void handleImport(true)}
                disabled={!token || sessionsLoading || !account || importing}
              >
                全部导入并分析
              </Button>
            ) : null}
            {selected.length === 0 && allSessions.length > 0 ? (
              <span className="text-[12px] text-ink-muted">先在上方勾选好友或群聊。</span>
            ) : null}
          </div>

          {progress ? (
            <div
              role="status"
              className="grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] text-ink-soft sm:grid-cols-4"
            >
              <span>
                总消息 <span className="tabular-nums text-ink">{progress.total}</span>
              </span>
              <span>
                已读取 <span className="tabular-nums text-ink">{progress.read}</span>
              </span>
              <span>
                已保存 <span className="tabular-nums text-ink">{progress.saved}</span>
              </span>
              <span>
                重复跳过 <span className="tabular-nums text-ink">{progress.duplicates}</span>
              </span>
              <span>
                失败 <span className="tabular-nums text-ink">{progress.failed}</span>
              </span>
              <span>
                会话进度{' '}
                <span className="tabular-nums text-ink">
                  {progress.done}/{progress.sessions}
                </span>
              </span>
              <span className="col-span-2 truncate">当前会话：{progress.current ?? '—'}</span>
            </div>
          ) : null}

          {mediaProgress ? (
            <p role="status" className="flex items-center gap-1.5 text-[12px] text-ink-soft">
              <Icon name="database" size={14} />
              {mediaProgress.current
                ? `正在提取媒体：${mediaProgress.current}（${mediaProgress.done}/${mediaProgress.total}）`
                : `媒体提取已完成 ${mediaProgress.total}/${mediaProgress.total}`}
            </p>
          ) : null}
          {mediaSummary ? (
            <p role="status" className="flex items-center gap-1.5 text-[13px] text-success">
              <Icon name="check" size={14} />
              {mediaSummary}
            </p>
          ) : null}

          {importError ? (
            <p role="alert" className="flex items-center gap-1.5 text-[13px] text-danger">
              <Icon name="alert" size={14} />
              {importError}
            </p>
          ) : null}
          {result ? (
            <div
              role="status"
              className="flex flex-col gap-1 rounded-md border border-line bg-surface px-3 py-2 text-[13px] text-ink-soft"
            >
              <span className={result.partial ? 'text-danger' : 'text-success'}>
                <Icon name={result.partial ? 'alert' : 'check'} size={14} />
                {result.partial ? '部分会话未完成，请核对后重试' : '读取完成'}
              </span>
              <span>
                成功导入 {result.sessions} 个会话，保存 {result.saved} 条消息，重复跳过{' '}
                {result.duplicates} 条，失败 {result.failed} 条。
              </span>
              <span className="text-[12px] text-ink-muted">本次读取范围：{result.range}</span>
              <div className="mt-1 flex flex-wrap gap-3 text-[12px]">
                <Link to={routes.contacts} className="font-medium text-accent hover:underline">
                  查看联系人
                </Link>
                {result.reportLink && (
                  <Link to={result.reportLink} className="font-medium text-accent hover:underline">
                    生成关系报告
                  </Link>
                )}
              </div>
            </div>
          ) : null}
          <p className="text-[11px] leading-relaxed text-ink-muted">
            聊天记录只保存到当前 Relation 数据空间，QQ 数据库保持只读；只有你主动发起 AI
            分析时，内容才会发送给所选模型供应商。
          </p>
        </div>
      </section>
    </>
  )
}
