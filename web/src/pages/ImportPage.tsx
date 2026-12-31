import { ChatFileImport } from '@/features/import/ChatFileImport'
import { wxKey } from '@/features/contacts/profile-sync'
import { listContactOverview } from '@/features/import/cloud'
import { active, beginTask, findTask, useTasks, type TaskHandle } from '@/features/tasks/tasks'
import { retryLocal } from '@/lib/retry'
import { useEffect, useRef, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'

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
  maskedWechatAccount,
  toNormalizedMessage,
  type WechatSession,
} from '@/features/import/wechat'
import { useWechatStore } from '@/features/import/wechat-store'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge } from '@/components/ui/Badge'
import { Button, linkButtonClass } from '@/components/ui/Button'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { Card } from '@/components/ui/Card'
import { Icon } from '@/components/ui/Icon'
import { Input } from '@/components/ui/Input'
import { PageHeader } from '@/components/common/PageHeader'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { Tabs, tabPanelProps, type TabItem } from '@/components/ui/Tabs'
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
  incomplete: '导入不完整',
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

function trackJob(task: TaskHandle, token: string, id: string) {
  task.patch({
    stage: '读取并保存消息',
    pause: () => {
      task.patch({ control: 'pausing' })
      requestImportPause(id)
    },
    stop: () => {
      task.patch({ control: 'stopping' })
      requestImportStop(id)
    },
  })
  const remove = useImportJobStore.subscribe((state) => {
    const j = state.jobs.find((row) => row.id === id)
    if (j)
      task.patch({
        progress:
          j.displayName +
          ' · ' +
          j.read +
          ' / ' +
          j.total +
          ' 条 · ' +
          j.batches +
          ' 批 · 新增 ' +
          j.saved +
          ' 条',
      })
  })
  return runImportJob(token, id).finally(() => {
    remove()
    task.patch({ stop: undefined, pause: undefined, control: null })
  })
}
function finishWechat(
  task: TaskHandle,
  jobs: ImportJob[],
  complete: boolean,
  mediaError?: string,
  cause?: unknown,
) {
  const saved = jobs.reduce((n, j) => n + j.saved, 0)
  const detail = '新增 ' + saved + ' 条'
  const issue = jobs.find((j) => j.lastError)
  const status = jobs.some((j) => j.status === 'paused')
    ? 'paused'
    : jobs.some((j) => j.status === 'stopped')
      ? 'cancelled'
      : complete && !mediaError
        ? 'completed'
        : jobs.some(
              (j) =>
                j.saved || j.duplicates || j.status === 'completed' || j.status === 'incomplete',
            )
          ? 'partial'
          : 'failed'
  task.finish(
    status,
    {
      stage: status === 'completed' ? '已保存' : '导入记录',
      path: status === 'completed' ? '/contacts' : '/import',
      detail: [
        detail,
        mediaError ||
          issue?.lastError ||
          (!complete && status !== 'paused' && status !== 'cancelled'
            ? '请核对会话范围并继续导入'
            : ''),
      ]
        .filter(Boolean)
        .join(' · '),
    },
    cause,
  )
}
export function ImportPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const files = location.search === '?source=file'
  const setPlatform = usePlatformStore((s) => s.setPlatform)
  const platform = usePlatformStore((state) => state.platform)
  const token = useAuthStore((state) => (state.status === 'authenticated' ? state.token : null))
  return (
    <>
      <Tabs
        label="导入来源"
        idPrefix="import-source"
        value={files ? 'file' : platform}
        items={[
          { value: 'wechat', label: '微信' },
          { value: 'qq', label: 'QQ' },
          { value: 'file', label: '文件导入' },
        ]}
        onChange={(v) => {
          void navigate(v === 'file' ? '/import?source=file' : '/import', { replace: true })
          if (v === 'wechat' || v === 'qq') setPlatform(v)
        }}
      />
      <div
        {...tabPanelProps('import-source', files ? 'file' : platform)}
        className="flex min-w-0 flex-col gap-5"
      >
        {files ? (
          <ChatFileImport />
        ) : platform === 'wechat' ? (
          <WechatImportPage />
        ) : (
          <div className="flex flex-col gap-5">
            <QqImportPanel token={token} />
          </div>
        )}
      </div>
    </>
  )
}

function WechatImportPage() {
  const navigate = useNavigate()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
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
  const busyTask = useTasks((state) =>
    state.items.some((t) => t.key === 'wechat-import' && active(t)),
  )
  const checkWechat = useWechatStore((state) => state.check)
  const connectWechatStore = useWechatStore((state) => state.connect)
  const refreshSessions = useWechatStore((state) => state.refreshSessions)
  const disconnectWechat = useWechatStore((state) => state.disconnect)

  const userId = useAuthStore((state) => state.user?.id ?? null)
  const wechatAccount = useWechatStore((state) => state.account)
  const wechatAccounts = useWechatStore((state) => state.accounts)
  const liveWechatAccount = useWechatStore((state) => state.liveAccount)
  const storedJobs = useImportJobStore((state) => state.jobs)
  const jobs = storedJobs.filter((job) => wechatAccount && job.account === wechatAccount)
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

  const [preparing, setPreparing] = useState(false)
  const [sessionQuery, setSessionQuery] = useState('')
  const [sessionFilter, setSessionFilter] = useState<SessionFilter>('all')
  const [selected, setSelected] = useState<string[]>([])
  const [legacyChoice, setLegacyChoice] = useState('')
  const [selectionAccount, setSelectionAccount] = useState(wechatAccount)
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
  const previewRequest = useRef<AbortController | null>(null)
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

  if (selectionAccount !== wechatAccount) {
    setSelectionAccount(wechatAccount)
    setSelected([])
    setPreview(null)
    setLegacyChoice('')
    setSessionQuery('')
    setSessionFilter('all')
    setImportMessage(null)
    setImportError(null)
    setMediaSummary(null)
    setMediaProgress(null)
    setMediaError(null)
    setStartText('')
    setEndText('')
  }
  const busy = !!runningJob || busyTask || preparing
  const connected = wechatStatus === 'connected' && !!wechatAccount
  const range = useMemo(() => {
    const start = startText ? new Date(startText).getTime() : undefined
    const end = endText
      ? new Date(endText).getTime() + (endText.length === 16 ? 59999 : 999)
      : undefined
    return {
      start: start !== undefined && !Number.isNaN(start) ? Math.floor(start / 1000) : undefined,
      end: end !== undefined && !Number.isNaN(end) ? Math.floor(end / 1000) : undefined,
    }
  }, [startText, endText])

  useEffect(() => {
    if (!authenticated) return
    const check = () => {
      if (document.visibilityState !== 'visible' || findTask('wechat-import')) return
      void checkWechat(requireToken())
    }
    const timer = window.setTimeout(check, 0)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
    }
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

  useEffect(() => () => previewRequest.current?.abort(), [wechatAccount])
  async function handlePreview(session: WechatSession) {
    if (!connected || !wechatAccount) return
    const controller = new AbortController()
    previewRequest.current = controller
    setPreviewing(true)
    setImportError(null)
    try {
      const data = await fetchWechatMessages(requireToken(), {
        wxid: wechatAccount,
        signal: controller.signal,
        session: session.username,
        start: range.start,
        end: range.end,
        limit: PREVIEW_LIMIT,
        offset: 0,
      })
      if (controller.signal.aborted || useWechatStore.getState().account !== wechatAccount) return
      if (data.wxid !== wechatAccount) throw new Error('账号已变化，请重新选择')
      if (data.partial) setImportError('当前预览不完整，部分数据不可用。')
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
      if (!controller.signal.aborted && useWechatStore.getState().account === wechatAccount)
        setImportError(errorText(error))
    } finally {
      if (previewRequest.current === controller) setPreviewing(false)
    }
  }

  /** 新建（或重置）一个全量导入任务；同一会话 + 时间范围复用同一条记录。 */
  function buildJob(session: WechatSession, account: string, externalKey: string): ImportJob {
    const now = Date.now()
    const id = importJobId(wxKey(account, session.username), range)
    const previous = jobs.find((job) => job.id === id && job.externalKey === externalKey)
    return {
      id,
      account,
      externalKey,
      remark: session.remark,
      remarkCleared: !useWechatStore.getState().partial && session.cleared?.includes('remark'),
      partial: !!useWechatStore.getState().partial,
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

  function jobSummary(results: ImportJob[]): string {
    return results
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
    if (!connected || busy) {
      setImportError('已有导入任务正在执行，请等待其完成')
      return
    }
    setImportError(null)
    setImportMessage(null)
    setMediaError(null)
    setMediaSummary(null)
    setMediaProgress(null)
    const task = beginTask({
      key: 'wechat-import',
      kind: '微信导入',
      stage: '核对微信账号和会话',
      platform: 'wechat',
      path: '/import',
    })
    if (!task) {
      setImportError('已有微信导入任务，请在任务中心查看。')
      return
    }
    let mediaError: string | undefined
    let cause: unknown
    try {
      const accessToken = requireToken()
      setPreparing(true)
      await retryLocal(() => refreshSessions(accessToken))
      const fresh = useWechatStore.getState()
      if (fresh.status !== 'connected' || !wechatAccount || fresh.account !== wechatAccount) {
        setSelected([])
        throw new Error('账号已切换，请重新选择会话')
      }
      const existing = await listContactOverview(accessToken, 'wechat')
      const matches = existing.filter(
        (c) =>
          c.source === 'wechat' &&
          !c.metadata?.accountWxid &&
          selected.includes(c.externalId) &&
          !existing.some((x) => x.externalId === wxKey(wechatAccount, c.externalId)),
      )
      const choice = JSON.stringify([wechatAccount, ...matches.map((c) => c.id)])
      if (matches.length && legacyChoice !== choice) {
        task.finish('paused', { stage: '等待确认历史联系人归属' })
        setLegacyChoice(choice)
        setImportError(
          '有 ' +
            matches.length +
            ' 位历史联系人未绑定微信账号。要沿用原档案，请先到联系人详情点「刷新资料」确认归属。如需独立保存为当前账号的新档案，请再次确认导入。',
        )
        return
      }
      setLegacyChoice('')
      const legacy = new Set(
        existing
          .filter((c) => c.source === 'wechat' && c.metadata?.accountWxid === wechatAccount)
          .map((c) => c.externalId),
      )
      const targets = selected
        .map((id) => fresh.sessions.find((item) => item.username === id))
        .filter((item): item is WechatSession =>
          Boolean(item && (item.kind === 'friend' || item.kind === 'group')),
        )
      const skipped = selected.length - targets.length
      if (targets.length === 0) {
        throw new Error('选中的会话不在允许导入的范围内（仅支持好友私聊与微信群聊）')
      }

      // The persisted recent-job list is bounded. Count this run independently.
      const results: ImportJob[] = []
      for (const session of targets) {
        const key = wxKey(wechatAccount, session.username)
        const job = buildJob(
          session,
          wechatAccount,
          legacy.has(session.username) ? session.username : key,
        )
        if (useImportJobStore.getState().scope !== jobScope)
          throw new Error('账号已变化，请重新选择')
        saveJob(job)
        try {
          // 一次点击后自动分批读完：先取总数，再每批读取并立即保存，直到全部完成。
          await trackJob(task, accessToken, job.id)
        } catch (e) {
          cause = e
          // 失败原因已写入任务记录，稍后统一汇总展示。
        }
        const latest = useImportJobStore.getState().jobs.find((item) => item.id === job.id)
        if (!latest || useImportJobStore.getState().scope !== jobScope)
          throw new Error('微信来源已变化，请核对已保存进度。')
        results.push(latest)
        if (latest.status === 'paused' || latest.status === 'stopped') {
          finishWechat(task, results, false, undefined, cause)
          setImportMessage(jobSummary(results))
          return
        }
      }
      const summary = `${jobSummary(results)}${skipped > 0 ? `；${skipped} 个非好友/非群聊会话已排除` : ''}`
      const allCompleted =
        !skipped &&
        results.length === targets.length &&
        results.every((j) => j.status === 'completed')
      // 只有全部会话数量核对通过才显示成功，否则如实报告差异。
      if (allCompleted) setImportMessage(summary)
      else setImportError(summary)

      // 媒体提取是独立步骤：仅文本模式下完全不触碰图片与表情。
      if (mediaMode === 'media') {
        task.patch({ stage: '提取并关联媒体' })
        const completedJobs = results.filter((j) => j.status === 'completed')
        if (completedJobs.length === 0) {
          finishWechat(task, results, false, '没有完整导入的会话，已跳过媒体提取', cause)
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
              wxid: job.account,
              session: job.sessionId,
              start: job.range.start,
              end: job.range.end,
            })
            totals.push(outcome.counts)
            if (outcome.items.length > 0) {
              const saved = await registerMedia({
                token: accessToken,
                source: 'wechat',
                contactExternalId: job.externalKey ?? job.sessionId,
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
        if (unmatched || merged.failed || merged.missing || merged.encrypted)
          failure ??= '部分媒体不可用或未关联，已保存可读取的消息。'
        if (failure) {
          mediaError = failure
          setMediaError(failure)
        }
      }
      finishWechat(task, results, allCompleted, mediaError, cause)
      if (mounted.current && analyze && allCompleted && !mediaError && results.length === 1) {
        const done = results[0]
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
      task.finish('failed', { detail: errorText(error) }, error)
      setImportError(errorText(error))
    } finally {
      task.finish('cancelled', { stage: '尚未开始写入' })
      setPreparing(false)
    }
  }

  /** 继续被中断或失败的批次：从任务记录里最后一个保存成功的位置接着读。 */
  async function handleResume(job: ImportJob) {
    const task = beginTask(
      {
        key: 'wechat-import',
        kind: '微信导入',
        stage: '恢复会话',
        platform: 'wechat',
        path: '/import',
      },
      true,
    )
    if (!task) {
      setImportError('请先等待已有微信导入任务结束。')
      return
    }
    setImportError(null)
    setImportMessage(null)
    try {
      if (!job.account || job.account !== wechatAccount)
        throw new Error('请从当前账号重新选择历史会话进行核对，原数据会保留')
      await retryLocal(() => refreshSessions(requireToken()))
      const live = useWechatStore.getState()
      if (
        live.account !== job.account ||
        live.status !== 'connected' ||
        useImportJobStore.getState().scope !== jobScope
      )
        throw new Error('微信账号变化，请重新选择会话。')
      const latestSession = live.sessions.find((s) => s.username === job.sessionId)
      if (!latestSession || latestSession.kind !== job.kind)
        throw new Error('暂时无法确认会话，请刷新后重试')
      // 每次继续前都以最新会话资料刷新任务快照，避免恢复旧任务时用过期昵称
      // 或头像覆盖刚刚同步过的联系人。
      const refreshedRemarkCleared = !live.partial && latestSession.cleared?.includes('remark')
      saveJob({
        ...job,
        displayName: latestSession.displayName,
        avatarUrl: latestSession.avatarUrl ?? null,
        remark: latestSession.remark,
        remarkCleared: refreshedRemarkCleared,
        partial: !!live.partial,
        ...(job.status === 'incomplete' || job.partial
          ? {
              offset: 0,
              total: 0,
              read: 0,
              saved: 0,
              duplicates: 0,
              failed: 0,
              batches: 0,
            }
          : {}),
      })
      await trackJob(task, requireToken(), job.id)
      const latest = useImportJobStore.getState().jobs.find((item) => item.id === job.id)
      finishWechat(task, latest ? [latest] : [], latest?.status === 'completed')
      if (latest) {
        const summary = jobSummary([latest])
        if (latest.status === 'completed') setImportMessage(summary)
        else setImportError(summary)
      }
    } catch (error) {
      task.finish('failed', { detail: errorText(error) }, error)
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
                      已连接 · {maskedWechatAccount(wechatAccount ?? '')}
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

          {wechatAccounts.length > 1 ? (
            <div
              className="mt-3 flex flex-wrap items-center gap-2"
              role="group"
              aria-label="活动微信账号"
            >
              {wechatAccounts.map((wxid) => (
                <Button
                  key={wxid}
                  size="sm"
                  variant={wxid === wechatAccount ? 'secondary' : 'ghost'}
                  aria-pressed={wxid === wechatAccount}
                  disabled={!authenticated || busy || previewing || wechatStatus === 'checking'}
                  onClick={() =>
                    void connectWechatStore(requireToken(), { force: false, wxid }).catch((error) =>
                      setImportError(errorText(error)),
                    )
                  }
                >
                  微信 {maskedWechatAccount(wxid)}
                </Button>
              ))}
            </div>
          ) : liveWechatAccount && !wechatAccount ? (
            <p className="mt-2 text-[12px] text-ink-muted">
              检测到活动微信账号 · {maskedWechatAccount(liveWechatAccount)}
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              variant={wechatAccount ? 'secondary' : 'primary'}
              size="md"
              onClick={() => void (wechatAccount ? handleRefresh() : handleConnect(true))}
              disabled={!authenticated || wechatStatus === 'checking' || busy || previewing}
              leadingIcon={wechatAccount ? 'spark' : 'database'}
            >
              {wechatStatus === 'checking'
                ? '正在核对账号…'
                : wechatAccount
                  ? '刷新会话'
                  : '连接并读取会话'}
            </Button>
            {wechatAccount || wechatStatus === 'checking' ? (
              <Button variant="ghost" size="md" disabled={busy} onClick={disconnectWechat}>
                断开连接
              </Button>
            ) : null}
            {connected ? (
              <Badge tone="success" dot>
                已读取 {sessions.length} 个会话
                {syncedAt ? ' · ' + new Date(syncedAt).toLocaleString('zh-CN') : ''}
              </Badge>
            ) : null}
          </div>
          <p className="mt-2 text-[12px] text-ink-muted">
            {busy
              ? '请先暂停或停止微信导入，再切换账号。'
              : '在微信中换号后刷新会话，或先断开再连接。已导入的数据会保留。'}
          </p>
        </div>
      </section>

      {/* 会话选择 */}
      <section aria-label="选择会话" className="flex flex-col gap-3">
        <SectionHeading title="选择会话" description="仅显示好友与群聊。" />
        <div className="surface-plain flex min-w-0 flex-col gap-4 rounded-lg p-4 sm:p-5">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 basis-52 flex-1">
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
              <div className="option-group">
                <LiquidIndicator value={selected.join(',')} />
                <ul className="divide-y divide-line/70">
                  {visibleSessions.map((session) => {
                    const checked = selected.includes(session.username)
                    return (
                      <li
                        key={session.username}
                        className="session-row flex items-center gap-3 px-3 py-2.5"
                      >
                        <input
                          type="checkbox"
                          id={`session-${session.username}`}
                          checked={checked}
                          disabled={!connected || !session.hasMessages}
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
                          disabled={!connected || !session.hasMessages || previewing}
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
        <div className="surface-plain flex min-w-0 flex-col gap-4 rounded-lg p-4 sm:p-5">
          <ImportMediaModeSelect
            value={mediaMode}
            onChange={setMediaMode}
            disabled={Boolean(runningJob) || preparing}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => void handleImport()}
              disabled={!authenticated || !connected || selected.length === 0 || busy}
              leadingIcon="upload"
            >
              导入选中的 {selected.length} 个会话
            </Button>
            {selected.length === 1 ? (
              <Button
                variant="secondary"
                onClick={() => void handleImport(true)}
                disabled={!authenticated || !connected || busy}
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
                        本机已保存{' '}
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
