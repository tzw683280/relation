import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'

import { useHelpStore } from '@/store/useHelpStore'
import { contactAnalysisLink, routes } from '@/constants/navigation'
import { usePlatformStore } from '@/store/usePlatformStore'
import { AppError } from '@/lib/errors'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { AssistantPairingCard } from '@/features/local-assistant/PairingCard'
import {
  importJobId,
  isJobActive,
  requestImportPause,
  requestImportStop,
  useImportJobStore,
  type ImportJob,
  type ImportJobStatus,
} from '@/features/import/import-jobs'
import { runImportJob } from '@/features/import/import-runner'
import { TaskControlBar } from '@/features/tasks/TaskControlBar'
import type { NormalizedMessage } from '@/features/import/types'
import {
  fetchWechatMessages,
  toNormalizedMessage,
  type WechatSession,
} from '@/features/import/wechat'
import { useWechatStore } from '@/features/import/wechat-store'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge } from '@/components/ui/Badge'
import { Button, linkButtonClass } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Icon } from '@/components/ui/Icon'
import { Input } from '@/components/ui/Input'
import { PageHeader } from '@/components/common/PageHeader'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { Tabs, type TabItem } from '@/components/ui/Tabs'
import { QqImportPanel } from '@/features/import/QqImportPanel'
import { ImportMediaModeSelect, type ImportMediaMode } from '@/features/media/MediaOptions'
import {
  describeMediaCounts,
  extractWechatMedia,
  mergeCounts,
  registerMedia,
  type MediaCounts,
} from '@/features/media/extract'

const PREVIEW_LIMIT = 200

type SessionFilter = 'all' | 'friend' | 'group'

const sessionFilterItems: ReadonlyArray<TabItem<SessionFilter>> = [
  { value: 'all', label: '全部' },
  { value: 'friend', label: '好友' },
  { value: 'group', label: '群聊' },
]

const jobStatusLabels: Record<ImportJobStatus, string> = {
  running: '导入中',
  pausing: '正在暂停…',
  paused: '已暂停 · 可继续',
  stopping: '正在停止…',
  stopped: '已停止 · 可继续',
  failed: '批次失败 · 可重试',
  completed: '全部导入完成',
  incomplete: '数量核对不一致',
}

const jobStatusTones: Record<
  ImportJobStatus,
  'success' | 'danger' | 'accent' | 'neutral' | 'warn'
> = {
  running: 'accent',
  pausing: 'warn',
  paused: 'warn',
  stopping: 'warn',
  stopped: 'neutral',
  failed: 'danger',
  completed: 'success',
  incomplete: 'danger',
}

const kindLabels: Record<string, string> = {
  text: '文本',
  image: '图片',
  voice: '语音',
  video: '视频',
  file: '文件',
  sticker: '表情',
  system: '系统',
  app: '应用消息',
  other: '其他',
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '未知时间'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function errorText(error: unknown): string {
  if (error instanceof AppError) return error.message
  if (error instanceof Error) return error.message
  return '操作失败，请重试'
}

export function ImportPage() {
  const platform = usePlatformStore((state) => state.platform)
  const token = useAuthStore((state) => (state.status === 'authenticated' ? state.token : null))
  return (
    <>
      <PlatformSwitcher />
      <div hidden={platform !== 'wechat'}>
        <WechatImportPage />
      </div>
      {platform === 'qq' ? (
        <div className="flex flex-col gap-5">
          <QqImportPanel token={token} />
        </div>
      ) : null}
    </>
  )
}

function WechatImportPage() {
  const navigate = useNavigate()
  const authStatus = useAuthStore((state) => state.status)
  const token = useAuthStore((state) => state.token)
  const authenticated = authStatus === 'authenticated' && Boolean(token)
  const openHelp = useHelpStore((state) => state.openHelp)

  const wechatStatus = useWechatStore((state) => state.status)
  const installed = useWechatStore((state) => state.installed)
  const running = useWechatStore((state) => state.running)
  const sessions = useWechatStore((state) => state.sessions)
  const wechatError = useWechatStore((state) => state.errorMessage)
  const wechatNotice = useWechatStore((state) => state.notice)
  const syncedAt = useWechatStore((state) => state.syncedAt)
  const restoreWechat = useWechatStore((state) => state.restore)
  const checkWechat = useWechatStore((state) => state.check)
  const connectWechatStore = useWechatStore((state) => state.connect)
  const refreshSessions = useWechatStore((state) => state.refreshSessions)
  const disconnectWechat = useWechatStore((state) => state.disconnect)

  const userId = useAuthStore((state) => state.user?.id ?? null)
  const wechatAccount = useWechatStore((state) => state.account)
  const jobs = useImportJobStore((state) => state.jobs)
  const loadJobs = useImportJobStore((state) => state.load)
  const saveJob = useImportJobStore((state) => state.save)

  // 任务记录按「Relation 用户 + 微信账号」持久化在本机，刷新或切页后可恢复。
  const jobScope = `${userId ?? 'anonymous'}:${wechatAccount ?? 'default'}`
  useEffect(() => {
    loadJobs(jobScope)
  }, [jobScope, loadJobs])

  // 网络恢复后自动重试尚未同步到云端的导入批次。
  useEffect(() => {
    const retry = () => loadJobs(jobScope)
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [jobScope, loadJobs])

  const runningJob =
    jobs.find(
      (job) => job.status === 'running' || job.status === 'pausing' || job.status === 'stopping',
    ) ?? null

  const [sessionQuery, setSessionQuery] = useState('')
  const [sessionFilter, setSessionFilter] = useState<SessionFilter>('all')
  const [selected, setSelected] = useState<string[]>([])
  const [startText, setStartText] = useState('')
  const [endText, setEndText] = useState('')
  const [preview, setPreview] = useState<{
    session: string
    displayName: string
    avatarUrl: string | null
    isGroup: boolean
    items: NormalizedMessage[]
    total: number
  } | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [importMessage, setImportMessage] = useState<string | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [mediaMode, setMediaMode] = useState<ImportMediaMode>('text')
  const [mediaProgress, setMediaProgress] = useState<{
    done: number
    total: number
    current: string | null
  } | null>(null)
  const [mediaSummary, setMediaSummary] = useState<string | null>(null)
  const [mediaError, setMediaError] = useState<string | null>(null)

  const range = useMemo(() => {
    const start = startText ? new Date(startText).getTime() : undefined
    const end = endText ? new Date(endText).getTime() : undefined
    return {
      start: start !== undefined && !Number.isNaN(start) ? Math.floor(start / 1000) : undefined,
      end: end !== undefined && !Number.isNaN(end) ? Math.floor(end / 1000) : undefined,
    }
  }, [startText, endText])

  useEffect(() => {
    restoreWechat()
  }, [restoreWechat])

  useEffect(() => {
    if (!authenticated) return
    // 只检测环境；已有缓存会话时不重复解密读取。
    // 放到下一轮事件循环，避免 effect 内同步 setState 造成级联渲染。
    const timer = window.setTimeout(() => {
      if (useWechatStore.getState().sessions.length === 0) void checkWechat(requireToken())
    }, 0)
    return () => window.clearTimeout(timer)
  }, [authenticated, checkWechat])

  async function handleConnect(force: boolean) {
    setImportError(null)
    try {
      await connectWechatStore(requireToken(), { force })
    } catch (error) {
      setImportError(errorText(error))
    }
  }

  async function handleRefresh() {
    setImportError(null)
    try {
      await refreshSessions(requireToken())
    } catch (error) {
      setImportError(errorText(error))
    }
  }

  async function handlePreview(session: WechatSession) {
    setPreviewing(true)
    setImportError(null)
    try {
      const data = await fetchWechatMessages(requireToken(), {
        session: session.username,
        start: range.start,
        end: range.end,
        limit: PREVIEW_LIMIT,
        offset: 0,
      })
      setPreview({
        session: session.username,
        displayName: data.displayName || session.displayName,
        avatarUrl: session.avatarUrl ?? null,
        isGroup: session.isGroup,
        items: data.items.map((item) =>
          toNormalizedMessage(item, data.displayName || session.displayName),
        ),
        total: data.total,
      })
    } catch (error) {
      setImportError(errorText(error))
    } finally {
      setPreviewing(false)
    }
  }

  /** 新建（或重置）一个全量导入任务；同一会话 + 时间范围复用同一条记录。 */
  function buildJob(session: WechatSession): ImportJob {
    const now = Date.now()
    const id = importJobId(session.username, range)
    const previous = jobs.find((job) => job.id === id)
    return {
      id,
      sessionId: session.username,
      displayName: session.displayName,
      kind: session.kind,
      avatarUrl: session.avatarUrl ?? null,
      range: { ...range },
      total: 0,
      offset: 0,
      read: 0,
      saved: 0,
      duplicates: 0,
      failed: 0,
      batches: 0,
      contactId: previous?.contactId ?? null,
      conversationId: previous?.conversationId ?? null,
      cloudTotal: null,
      status: 'paused',
      lastError: null,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    }
  }

  function jobSummary(jobIds: string[]): string {
    const latest = useImportJobStore.getState().jobs
    return jobIds
      .map((id) => latest.find((job) => job.id === id))
      .filter((job): job is ImportJob => Boolean(job))
      .map((job) => {
        const base = `${job.displayName}：总数 ${job.total} / 读取 ${job.read} / 保存 ${job.saved} / 重复跳过 ${job.duplicates} / 失败 ${job.failed}（${jobStatusLabels[job.status]}）`
        return job.lastError ? `${base}，${job.lastError}` : base
      })
      .join('；')
  }

  async function handleImport(analyze = false) {
    if (selected.length === 0) {
      setImportError('请先选择至少一个会话')
      return
    }
    if (runningJob) {
      setImportError('已有导入任务正在执行，请等待其完成')
      return
    }
    setImportError(null)
    setImportMessage(null)
    setMediaError(null)
    setMediaSummary(null)
    setMediaProgress(null)
    try {
      const accessToken = requireToken()
      const targets = selected
        .map((id) => sessions.find((item) => item.username === id))
        .filter((item): item is WechatSession =>
          Boolean(item && (item.kind === 'friend' || item.kind === 'group')),
        )
      const skipped = selected.length - targets.length
      if (targets.length === 0) {
        setImportError('选中的会话不在允许导入的范围内（仅支持好友私聊与微信群聊）')
        return
      }

      const jobIds: string[] = []
      for (const session of targets) {
        const job = buildJob(session)
        saveJob(job)
        jobIds.push(job.id)
        try {
          // 一次点击后自动分批读完：先取总数，再每批读取并立即保存，直到全部完成。
          await runImportJob(accessToken, job.id)
        } catch {
          // 失败原因已写入任务记录，稍后统一汇总展示。
        }
        const latest = useImportJobStore.getState().jobs.find((item) => item.id === job.id)
        if (latest?.status === 'paused' || latest?.status === 'stopped') break
      }
      const summary = `${jobSummary(jobIds)}${skipped > 0 ? `；${skipped} 个非好友/非群聊会话已排除` : ''}`
      const allCompleted = jobIds.every(
        (id) =>
          useImportJobStore.getState().jobs.find((item) => item.id === id)?.status === 'completed',
      )
      // 只有全部会话数量核对通过才显示成功，否则如实报告差异。
      if (allCompleted) setImportMessage(summary)
      else setImportError(summary)

      // 媒体提取是独立步骤：仅文本模式下完全不触碰图片与表情。
      if (mediaMode === 'media') {
        const completedJobs = jobIds
          .map((id) => useImportJobStore.getState().jobs.find((item) => item.id === id))
          .filter((job): job is ImportJob => Boolean(job && job.status === 'completed'))
        if (completedJobs.length === 0) {
          setMediaError('没有完整导入的会话，已跳过媒体提取')
          return
        }
        const totals: MediaCounts[] = []
        let linked = 0
        let unmatched = 0
        let failure: string | null = null
        for (const [index, job] of completedJobs.entries()) {
          setMediaProgress({ done: index, total: completedJobs.length, current: job.displayName })
          try {
            const outcome = await extractWechatMedia(accessToken, {
              session: job.sessionId,
              start: job.range.start,
              end: job.range.end,
            })
            totals.push(outcome.counts)
            if (outcome.items.length > 0) {
              const saved = await registerMedia({
                token: accessToken,
                source: 'wechat',
                contactExternalId: job.sessionId,
                items: outcome.items,
              })
              linked += saved.linked
              unmatched += saved.unmatched
            }
          } catch (error) {
            failure = `${job.displayName}：${errorText(error)}`
          }
        }
        setMediaProgress({ done: completedJobs.length, total: completedJobs.length, current: null })
        const merged = mergeCounts(totals)
        setMediaSummary(
          `媒体提取完成：${describeMediaCounts(merged)} · 关联消息 ${linked} 条${
            unmatched > 0 ? ` · 未关联 ${unmatched} 条` : ''
          }`,
        )
        if (failure) setMediaError(failure)
      }
      if (analyze && allCompleted && jobIds.length === 1) {
        const done = useImportJobStore.getState().jobs.find((job) => job.id === jobIds[0])
        if (done?.contactId)
          void navigate(
            contactAnalysisLink(done.contactId, {
              conversationId: done.conversationId,
              start:
                range.start !== undefined ? new Date(range.start * 1000).toISOString() : undefined,
              end: range.end !== undefined ? new Date(range.end * 1000).toISOString() : undefined,
            }),
          )
      }
    } catch (error) {
      setImportError(errorText(error))
    }
  }

  /** 继续被中断或失败的批次：从任务记录里最后一个保存成功的位置接着读。 */
  async function handleResume(job: ImportJob) {
    setImportError(null)
    setImportMessage(null)
    try {
      await runImportJob(requireToken(), job.id)
      const latest = useImportJobStore.getState().jobs.find((item) => item.id === job.id)
      if (latest) {
        const summary = jobSummary([latest.id])
        if (latest.status === 'completed') setImportMessage(summary)
        else setImportError(summary)
      }
    } catch (error) {
      setImportError(`${job.displayName}：${errorText(error)}`)
    }
  }

  /** 暂停：通知运行循环在下一批写入完成后停下，不在批次中间截断。 */
  function handlePause(job: ImportJob) {
    if (!isJobActive(job.id)) {
      useImportJobStore.getState().patch(job.id, { status: 'paused' })
      return
    }
    requestImportPause(job.id)
    useImportJobStore.getState().patch(job.id, { status: 'pausing' })
  }

  /** 停止：保留已写入的消息与游标，之后的批次不再提交。 */
  function handleStop(job: ImportJob) {
    if (!isJobActive(job.id)) {
      useImportJobStore.getState().patch(job.id, { status: 'stopped' })
      return
    }
    requestImportStop(job.id)
    useImportJobStore.getState().patch(job.id, { status: 'stopping' })
  }

  const visibleSessions = sessions.filter((session) => {
    // 只展示好友私聊与微信群聊；其余类型即使来自旧缓存也不渲染。
    if (session.kind !== 'friend' && session.kind !== 'group') return false
    if (sessionFilter === 'friend' && session.isGroup) return false
    if (sessionFilter === 'group' && !session.isGroup) return false
    if (!sessionQuery.trim()) return true
    return session.displayName.toLowerCase().includes(sessionQuery.trim().toLowerCase())
  })

  return (
    <>
      <PageHeader
        eyebrow="导入"
        title="导入微信聊天记录"
        description="连接本机微信，勾选好友或群聊，预览后导入。"
        accent="sage"
        actions={
          <>
            <Link
              to={`${routes.analysis}?mode=manage`}
              className={linkButtonClass('secondary', 'md')}
            >
              文件分析
            </Link>
            <button
              type="button"
              onClick={() => openHelp('usage')}
              className={linkButtonClass('secondary', 'md')}
            >
              导入说明
            </button>
          </>
        }
      />

      {!authenticated ? (
        <Card tone="muted" className="flex flex-wrap items-center gap-3 p-4">
          <Icon name="lock" size={17} className="text-accent" />
          <p className="text-[13px] text-ink-soft">
            无法连接本机 Relation 服务。请通过桌面 Relation 图标启动后重试。
          </p>
        </Card>
      ) : null}

      {/* 微信连接 */}
      <section aria-label="微信连接" className="flex flex-col gap-3">
        <SectionHeading title="微信连接" description="只读读取本机微信记录，不修改微信数据。" />
        <AssistantPairingCard
          onPaired={() => {
            if (authenticated) void checkWechat(requireToken())
          }}
        />
        <div className="surface-plain rounded-lg p-4">
          {wechatError ? (
            <div className="flex items-start gap-2 text-[13px] text-danger">
              <Icon name="alert" size={15} className="mt-0.5" />
              <div className="flex flex-col gap-1">
                <span>{wechatError}</span>
                <span className="text-[11px] text-ink-muted">
                  请确认微信已登录、本机助手已运行并与当前账号配对，然后重试。
                </span>
              </div>
            </div>
          ) : (
            <dl className="grid gap-3 text-[13px] sm:grid-cols-2">
              <div className="flex items-center gap-2">
                <dt className="text-ink-muted">微信</dt>
                <dd>
                  {installed ? (
                    <Badge tone="success" dot>
                      已安装
                    </Badge>
                  ) : installed === false ? (
                    <Badge tone="danger">未安装</Badge>
                  ) : (
                    <span className="text-ink-muted">检测中…</span>
                  )}
                </dd>
              </div>
              <div className="flex items-center gap-2">
                <dt className="text-ink-muted">连接状态</dt>
                <dd>
                  {wechatStatus === 'connected' ? (
                    <Badge tone="success" dot>
                      已连接
                    </Badge>
                  ) : wechatStatus === 'checking' ? (
                    <span className="text-ink-muted">连接中…</span>
                  ) : running === false ? (
                    <span className="text-ink-muted">微信未运行</span>
                  ) : (
                    <span className="text-ink-muted">未连接</span>
                  )}
                </dd>
              </div>
            </dl>
          )}

          {wechatNotice ? (
            <p role="status" className="mt-3 flex items-start gap-1.5 text-[12px] text-ink-muted">
              <Icon name="info" size={14} className="mt-0.5" />
              {wechatNotice}
            </p>
          ) : null}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            {sessions.length === 0 ? (
              <Button
                onClick={() => void handleConnect(true)}
                disabled={!authenticated || wechatStatus === 'checking'}
                leadingIcon="database"
              >
                {wechatStatus === 'checking' ? '正在读取…' : '连接并读取会话'}
              </Button>
            ) : (
              <>
                <Button
                  variant="secondary"
                  size="md"
                  onClick={() => void handleRefresh()}
                  disabled={!authenticated}
                  leadingIcon="spark"
                >
                  刷新会话
                </Button>
                {wechatStatus !== 'connected' ? (
                  <Button
                    variant="ghost"
                    size="md"
                    onClick={() => void handleConnect(true)}
                    disabled={!authenticated || wechatStatus === 'checking'}
                  >
                    重新连接
                  </Button>
                ) : null}
                <Button variant="ghost" size="md" onClick={disconnectWechat}>
                  断开连接
                </Button>
              </>
            )}
            {sessions.length > 0 ? (
              <Badge tone="success" dot>
                已读取 {sessions.length} 个会话
                {syncedAt ? ` · ${new Date(syncedAt).toLocaleString('zh-CN')}` : ''}
              </Badge>
            ) : null}
          </div>
        </div>
      </section>

      {/* 会话选择 */}
      <section aria-label="选择会话" className="flex flex-col gap-3">
        <SectionHeading title="选择会话" description="仅显示好友与群聊。" />
        <div className="surface-plain flex flex-col gap-3 rounded-lg p-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-56 flex-1">
              <Input
                label="搜索"
                placeholder="按昵称或群名搜索"
                value={sessionQuery}
                onChange={(event) => setSessionQuery(event.target.value)}
                leadingIcon="search"
              />
            </div>
            <Tabs
              items={sessionFilterItems}
              value={sessionFilter}
              onChange={setSessionFilter}
              label="会话分类"
              idPrefix="wechat-session-filter"
            />
            <div className="flex items-center gap-2 text-[12px] text-ink-muted">
              <span>已选 {selected.length} 个</span>
              {selected.length > 0 ? (
                <Button variant="ghost" size="sm" onClick={() => setSelected([])}>
                  清空
                </Button>
              ) : null}
            </div>
          </div>

          <div className="max-h-80 overflow-y-auto rounded-md border border-line">
            {visibleSessions.length === 0 ? (
              <p className="px-4 py-6 text-center text-[13px] text-ink-muted">
                {sessions.length === 0 ? '连接微信后在此选择会话' : '没有匹配的会话'}
              </p>
            ) : (
              <ul className="divide-y divide-line/70">
                {visibleSessions.map((session) => {
                  const checked = selected.includes(session.username)
                  return (
                    <li key={session.username} className="flex items-center gap-3 px-3 py-2">
                      <input
                        type="checkbox"
                        id={`session-${session.username}`}
                        checked={checked}
                        disabled={!session.hasMessages}
                        onChange={() =>
                          setSelected((current) =>
                            current.includes(session.username)
                              ? current.filter((item) => item !== session.username)
                              : [...current, session.username],
                          )
                        }
                        className="size-4 accent-accent"
                      />
                      <ContactAvatar
                        name={session.displayName}
                        avatarUrl={session.avatarUrl}
                        platform="wechat"
                        size="md"
                        isGroup={session.isGroup}
                      />
                      <label
                        htmlFor={`session-${session.username}`}
                        className="flex min-w-0 flex-1 flex-col"
                      >
                        <span className="flex items-center gap-2 text-[13px] font-medium text-ink">
                          <span className="truncate">{session.displayName}</span>
                          {session.isGroup ? <Badge tone="outline">群聊</Badge> : null}
                          {!session.hasMessages ? <Badge tone="neutral">无消息</Badge> : null}
                        </span>
                        <span className="truncate text-[11px] text-ink-muted">
                          {session.summary}
                        </span>
                      </label>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={!session.hasMessages || previewing}
                        onClick={() => void handlePreview(session)}
                      >
                        预览
                      </Button>
                    </li>
                  )
                })}
              </ul>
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
            {preview ? <Badge tone="accent">当前预览命中 {preview.total} 条</Badge> : null}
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
              platform="wechat"
              size="md"
              isGroup={preview.isGroup}
            />
            <SectionHeading
              title={`预览：${preview.displayName}`}
              description={`共 ${preview.total} 条，展示前 ${preview.items.length} 条。`}
            />
          </div>
          <div className="surface-plain max-h-96 overflow-auto rounded-lg">
            <table className="w-full min-w-[640px] border-collapse text-left">
              <caption className="sr-only">聊天记录预览</caption>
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
                {preview.items.map((message, index) => (
                  <tr key={`${message.externalId ?? 'msg'}-${index}`} className="align-top">
                    <td className="px-4 py-2 text-xs whitespace-nowrap text-ink-muted tabular-nums">
                      {formatTime(message.timestamp)}
                    </td>
                    <td className="px-4 py-2 text-[13px] whitespace-nowrap text-ink-soft">
                      {message.senderIsSelf ? '我' : message.senderName}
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
                        <span className="text-ink-muted">
                          [{kindLabels[message.kind]}]{' '}
                          {mediaMode === 'media' ? '媒体将在导入后提取' : '仅文本模式，不提取媒体'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* 导入确认 */}
      <section aria-label="导入确认" className="flex flex-col gap-3">
        <SectionHeading title="确认导入" />
        <div className="surface-plain flex flex-col gap-3 rounded-lg p-4">
          <ImportMediaModeSelect
            value={mediaMode}
            onChange={setMediaMode}
            disabled={Boolean(runningJob)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => void handleImport()}
              disabled={!authenticated || selected.length === 0 || Boolean(runningJob)}
              leadingIcon="upload"
            >
              导入选中的 {selected.length} 个会话
            </Button>
            {selected.length === 1 ? (
              <Button
                variant="secondary"
                onClick={() => void handleImport(true)}
                disabled={!authenticated || Boolean(runningJob)}
              >
                全部导入并分析
              </Button>
            ) : null}
          </div>
          {mediaProgress ? (
            <p role="status" className="flex items-center gap-1.5 text-[12px] text-ink-soft">
              <Icon name="database" size={14} />
              {mediaProgress.current
                ? `正在提取媒体 ${mediaProgress.done + 1}/${mediaProgress.total}：${mediaProgress.current}`
                : `媒体提取已完成 ${mediaProgress.total}/${mediaProgress.total}`}
            </p>
          ) : null}
          {mediaSummary ? (
            <p role="status" className="flex items-center gap-1.5 text-[13px] text-success">
              <Icon name="check" size={14} />
              {mediaSummary}
            </p>
          ) : null}
          {mediaError ? (
            <p role="alert" className="flex items-center gap-1.5 text-[13px] text-danger">
              <Icon name="alert" size={14} />
              {mediaError}
            </p>
          ) : null}
          {importMessage ? (
            <p role="status" className="flex items-center gap-1.5 text-[13px] text-success">
              <Icon name="check" size={14} />
              {importMessage}
            </p>
          ) : null}
          {importError ? (
            <p role="alert" className="flex items-center gap-1.5 text-[13px] text-danger">
              <Icon name="alert" size={14} />
              {importError}
            </p>
          ) : null}
          <p className="text-[11px] leading-relaxed text-ink-muted">
            聊天记录保存到当前 Relation 数据空间；只有你主动发起 AI
            分析时，内容才会发送给你选择的模型供应商。
          </p>
        </div>
      </section>

      {/* 导入任务 */}
      {jobs.length > 0 ? (
        <section aria-label="导入任务" className="flex flex-col gap-3">
          <SectionHeading title="导入任务" description="进度自动保存，可随时暂停或继续。" />
          <div className="surface-plain rounded-lg p-4">
            <ul className="flex flex-col divide-y divide-line/70">
              {jobs.map((job) => {
                const ratio =
                  job.total > 0
                    ? Math.min(100, Math.round((job.read / job.total) * 100))
                    : job.status === 'completed'
                      ? 100
                      : 0
                return (
                  <li key={job.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <ContactAvatar
                        name={job.displayName}
                        avatarUrl={job.avatarUrl}
                        platform="wechat"
                        size="md"
                        isGroup={job.kind === 'group'}
                      />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                        {job.displayName}
                      </span>
                      <Badge tone={job.kind === 'group' ? 'outline' : 'neutral'}>
                        {job.kind === 'group' ? '群聊' : '好友'}
                      </Badge>
                      <Badge tone={jobStatusTones[job.status]} dot>
                        {jobStatusLabels[job.status]}
                      </Badge>
                      <Badge tone={job.syncedAt ? 'success' : job.syncError ? 'warn' : 'outline'}>
                        {job.syncedAt ? '已保存' : job.syncError ? '仅本机 · 待重试' : '待同步'}
                      </Badge>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-line">
                      <div
                        className="h-full rounded-full bg-accent transition-[width]"
                        style={{ width: `${ratio}%` }}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] text-ink-soft sm:grid-cols-3">
                      <span>
                        总数 <span className="tabular-nums text-ink">{job.total}</span>
                      </span>
                      <span>
                        已读取 <span className="tabular-nums text-ink">{job.read}</span>
                      </span>
                      <span>
                        已保存 <span className="tabular-nums text-ink">{job.saved}</span>
                      </span>
                      <span>
                        重复跳过 <span className="tabular-nums text-ink">{job.duplicates}</span>
                      </span>
                      <span>
                        失败 <span className="tabular-nums text-ink">{job.failed}</span>
                      </span>
                      <span>
                        云端已保存{' '}
                        <span className="tabular-nums text-ink">{job.cloudTotal ?? '—'}</span>
                      </span>
                    </div>
                    {job.lastError ? (
                      <p className="text-[12px] text-danger">{job.lastError}</p>
                    ) : null}
                    <TaskControlBar
                      status={job.status}
                      onPause={() => handlePause(job)}
                      onStop={() => handleStop(job)}
                      onResume={() => void handleResume(job)}
                      resumeLabel={job.status === 'failed' ? '重试失败的批次' : '继续导入'}
                      disabled={!authenticated || (runningJob !== null && runningJob.id !== job.id)}
                    />
                  </li>
                )
              })}
            </ul>
          </div>
        </section>
      ) : null}
    </>
  )
}
import { PlatformSwitcher } from '@/components/layout/Topbar'
