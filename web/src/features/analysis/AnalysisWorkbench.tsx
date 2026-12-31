import { beginTask, findTask } from '@/features/tasks/tasks'
import { useLocation } from 'react-router-dom'
import { Select } from '@/components/ui/Input'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { analysisProfile } from './cloud-analysis'
import { digest } from './reuse'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { requireToken, useAuthStore } from '@/features/auth/store'
import {
  describeAnalysisFailure,
  integrateReports,
  type AnalysisFailureView,
  type CloudReportContent,
  type IntegrationReportInput,
} from '@/features/analysis/cloud-analysis'
import { estimateMessagesTokens, planReading } from '@/features/analysis/capacity'
import { parseChatFile, sortByTime } from '@/features/analysis/transcript'
import { loadSavedReport, MIN_ANALYSIS_MESSAGES } from '@/features/analysis/engine'
import {
  createSession,
  getSession,
  listSessions,
  type AnalysisSession,
} from '@/features/analysis/sessions'
import { createProject, listProjects, type AnalysisProject } from '@/features/analysis/projects'
import { CloudReportView } from '@/features/analysis/CloudReportView'
import { EvidenceDialog } from '@/features/evidence/EvidenceDialog'
import {
  FailureNotice,
  ModelSelect,
  SessionStatusCard,
  ThinkingLevelSelect,
  type ContactIdentity,
} from '@/features/analysis/AnalysisUi'
import { resolveSelection, useModelOptions } from '@/features/analysis/models'
import { FocusInput } from '@/features/analysis/FocusInput'
import {
  distillFocus,
  loadFocusDraft,
  normalizeFocusInput,
  saveFocusDraft,
  type AnalysisFocusInput,
} from '@/features/analysis/focus'
import { useThinkingLevel } from '@/features/analysis/thinking-preference'
import { resolveAnalysisProvider } from '@/features/analysis/provider'
import { useSessionRunner } from '@/features/analysis/useSessionRunner'
import { AnalysisMaterialSelect } from '@/features/media/MediaOptions'
import { useAnalysisMedia } from '@/features/media/useAnalysisMedia'
import { listReports, saveReport, type CloudReport } from '@/features/reports/cloud'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { fetchMemoryContext } from '@/features/memory/api'
import { autoUpdateMemories } from '@/features/memory/extract'
import { usePlatformStore } from '@/store/usePlatformStore'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { useToast } from '@/components/ui/Toast'

const PLATFORM_LABELS: Record<string, string> = {
  wechat: '微信',
  qq: 'QQ',
  file: '文件导入',
}

/** 身份解析的输入：只按联系人自身 ID 匹配，不做同名或跨平台匹配。 */
interface IdentitySource {
  contactId?: string | null
  name?: string | null
  platform?: string | null
  isGroup?: boolean
}

function formatDateTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '未知时间'
  const pad = (item: number) => String(item).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatRange(firstAt: number | null, lastAt: number | null): string {
  if (firstAt === null && lastAt === null) return '时间未知'
  const format = (value: number | null) =>
    value === null ? '?' : formatDateTime(new Date(value).toISOString()).slice(0, 10)
  return `${format(firstAt)} ~ ${format(lastAt)}`
}

const STATUS_LABEL: Record<string, string> = {
  ready: '待开始',
  reading: '阅读中',
  synthesizing: '综合生成中',
  saving: '待保存',
  paused: '已暂停',
  stopped: '已停止',
  failed: '失败',
  completed: '已完成',
}

/** 报告的可整合范围：优先按联系人，其次按分析项目。两者都没有时不能安全整合。 */
function reportScopeKey(report: CloudReport): string | null {
  if (report.contactId) return `contact:${report.contactId}`
  if (report.projectId) return `project:${report.projectId}`
  return null
}

/** 文件内容校验值：同一文件重复上传时复用已有项目与批次，避免重复扣费。 */
async function checksumOf(name: string, raw: string): Promise<string> {
  const content = `${name}\u0000${raw}`
  try {
    if (globalThis.crypto?.subtle) {
      const digest = await globalThis.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(content),
      )
      return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
    }
  } catch {
    // 非安全上下文没有 subtle，退化为长度 + FNV 校验，仍可识别重复文件。
  }
  let hash = 2166136261
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `fnv-${(hash >>> 0).toString(16)}-${content.length}`
}

interface UploadedFile {
  name: string
  messages: ReturnType<typeof parseChatFile>['messages']
  warnings: string[]
  checksum: string
  chars: number
  tokens: number
}

/**
 * 独立关系分析页：
 * - 记录能放进所选模型上下文时，上传后即作为一条分析记录一次分析完成；
 * - 只有超出容量时才按安全消息边界拆成多个批次，每批生成一份独立报告；
 * - 批次归属于分析项目，上传记录与进度持久化在服务端；
 * - 多份已完成报告可以整合为一份跨阶段报告，整合只读取报告内容，不重读原始聊天。
 */
export function AnalysisWorkbench({ integrateOnly = false }: { integrateOnly?: boolean } = {}) {
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const token = useAuthStore((state) => state.token)
  const user = useAuthStore((state) => state.user)
  const toast = useToast()
  const { options, selection, setSelection } = useModelOptions()
  const [thinkingLevel, setThinkingLevel] = useThinkingLevel(user?.id)

  const [uploaded, setUploaded] = useState<UploadedFile | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [consent, setConsent] = useState(false)
  const [projects, setProjects] = useState<AnalysisProject[]>([])
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null)
  const [sessions, setSessions] = useState<AnalysisSession[] | null>(null)
  const [reports, setReports] = useState<CloudReport[]>([])
  const [contacts, setContacts] = useState<CloudContactOverview[]>([])
  const [current, setCurrent] = useState<AnalysisSession | null>(null)
  const [starting, setStarting] = useState(false)
  const [viewing, setViewing] = useState<CloudReportContent | null>(null)
  const [viewingMeta, setViewingMeta] = useState<{
    contactId?: string | null
    identity: ContactIdentity | null
    focus: AnalysisFocusInput | null
  } | null>(null)
  const [reportOpen, setReportOpen] = useState(false)
  const [evidenceIds, setEvidenceIds] = useState<string[]>([])
  const [creating, setCreating] = useState(false)

  const [focus, setFocus] = useState<AnalysisFocusInput>(() => loadFocusDraft())
  const [selectedReportIds, setSelectedReportIds] = useState<string[]>([])
  const [integrateOpen, setIntegrateOpen] = useState(false)
  const [integrating, setIntegrating] = useState(false)
  const [integrateError, setIntegrateError] = useState<AnalysisFailureView | null>(null)
  const [integratePhase, setIntegratePhase] = useState<string | null>(null)

  const platform = usePlatformStore((state) => state.platform)

  const location = useLocation()
  useEffect(() => {
    const requested = new URLSearchParams(location.search).get('session')
    if (!token || !requested) return
    let live = true
    void getSession(token, requested)
      .then((s) => {
        if (!live || s.id !== requested || s.source !== 'file') return
        setActiveProjectId(s.projectId)
        setCurrent(findTask('analysis:' + s.id)?.session ?? s)
      })
      .catch(() => {
        if (live) toast.show({ title: '无法恢复该分析任务，请从项目中重新选择。', tone: 'warn' })
      })
    return () => {
      live = false
    }
  }, [location.key, location.search, token, toast])
  const refresh = useCallback(async () => {
    if (!authenticated) return
    const accessToken = requireToken()
    const [projectList, sessionList, reportList, contactList] = await Promise.all([
      listProjects(accessToken),
      listSessions(accessToken, { limit: 100 }),
      listReports(accessToken, 200, undefined, platform),
      // 头像只取当前平台下该联系人自身的地址，不做同名或跨平台匹配。
      listContactOverview(accessToken, platform),
    ])
    // 快速来回切换平台时，丢弃已经过期的报告结果。
    if (usePlatformStore.getState().platform !== platform) {
      return { projectList, sessionList, reportList: [] }
    }
    setProjects(projectList)
    setSessions(sessionList)
    setReports(reportList)
    setContacts(contactList)
    return { projectList, sessionList, reportList }
  }, [authenticated, platform])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refresh().catch(() => {
        setSessions([])
        setProjects([])
        setContacts([])
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [refresh])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSelectedReportIds([])
      // 先清空报告与联系人列表，避免新平台请求失败时继续展示其他平台的内容。
      setReports([])
      setContacts([])
    }, 0)
    return () => window.clearTimeout(timer)
  }, [platform])

  /** 当前平台下的联系人索引：只按联系人自身 ID 精确匹配。 */
  const contactById = useMemo(
    () => new Map(contacts.map((contact) => [contact.id, contact])),
    [contacts],
  )

  const identityOf = useCallback(
    (source: IdentitySource): ContactIdentity | null => {
      const found = source.contactId ? contactById.get(source.contactId) : undefined
      const name = found?.displayName ?? source.name ?? null
      if (!name) return null
      return {
        name,
        avatarUrl: found?.avatarUrl ?? null,
        platform: found?.source ?? source.platform ?? null,
        isGroup: found ? found.kind === 'group' : Boolean(source.isGroup),
      }
    },
    [contactById],
  )

  /** 从报告内容里取回身份与重点；旧格式报告没有 scope 时回退到列表数据。 */
  const openReportContent = useCallback(
    (
      content: unknown,
      fallback: {
        contactId?: string | null
        name?: string | null
        platform?: string | null
        isGroup?: boolean
        focus?: AnalysisFocusInput | null
      },
    ) => {
      const scope = (content as Partial<CloudReportContent> | null | undefined)?.scope
      setViewing(content as CloudReportContent)
      setViewingMeta({
        contactId: fallback.contactId,
        identity: identityOf({
          contactId: fallback.contactId ?? null,
          name: scope?.contactName ?? fallback.name ?? null,
          platform: fallback.platform ?? null,
          isGroup: scope?.isGroup ?? fallback.isGroup,
        }),
        focus: fallback.focus ?? null,
      })
      setReportOpen(true)
    },
    [identityOf],
  )

  /** 已保存报告对应的分析任务重点；找不到任务时不做猜测。 */
  const focusOfReport = useCallback(
    (reportId: string | null | undefined) =>
      (sessions ?? []).find((item) => item.reportId && item.reportId === reportId)?.focus ?? null,
    [sessions],
  )

  /** 图片分析是可选的独立增强；默认纯文本，不读取图片、不调用视觉模型。 */
  const media = useAnalysisMedia({ token: token ?? '', contactId: current?.contactId ?? null })

  const runner = useSessionRunner({
    selected: current,
    token: token ?? '',
    thinkingLevel,
    mediaMode: media.mode,
    visionKey: media.visionModelKey,
    onSession: (next) => {
      setCurrent(next)
      setSessions((previous) =>
        previous ? previous.map((item) => (item.id === next.id ? next : item)) : previous,
      )
    },
    onCompleted: (result, provider, action) => {
      // 分析完成后增量更新长期记忆：只读取尚未用于记忆提取的新消息，
      // 失败不影响报告与当前界面。
      if (action !== 'save' && token && result.report.scope.contactId && result.reportId) {
        void autoUpdateMemories({
          token,
          provider,
          contactId: result.report.scope.contactId,
          contactName: result.report.scope.contactName,
          platform,
          isGroup: result.report.scope.isGroup,
          trigger: 'analysis',
          sourceId: result.reportId,
          thinkingLevel,
        }).catch(() => undefined)
      }
    },
    resolveMemoryContext: async (session) => {
      if (!token || !session.contactId) return null
      try {
        const context = await fetchMemoryContext(token, {
          kind: 'analysis',
          contactId: session.contactId,
          maxChars: 1400,
        })
        return context.text || null
      } catch {
        // 记忆上下文不可用时按无记忆分析，不影响主流程。
        return null
      }
    },
    resolveImageContext: media.resolveImageContext,
  })

  const activeProject = useMemo(
    () => projects.find((item) => item.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  )

  const batches = useMemo(() => {
    if (!activeProjectId || !sessions) return []
    return sessions
      .filter((item) => item.projectId === activeProjectId)
      .sort((a, b) => (a.batchIndex ?? 0) - (b.batchIndex ?? 0))
  }, [sessions, activeProjectId])

  const completedBatches = batches.filter((item) => item.status === 'completed')

  /**
   * 多报告整合的数据源：所有已完成的历史单项报告，而不是只看当前上传项目的批次。
   * 不同联系人/不同项目的报告仍可被选中，但开始整合前必须校验它们属于同一范围。
   */
  const integrationCandidates = useMemo(
    () =>
      reports.filter(
        (report) =>
          report.reportKind !== 'integrated' &&
          report.status === 'completed' &&
          reportScopeKey(report) !== null,
      ),
    [reports],
  )

  const integratedReports = useMemo(
    () => reports.filter((report) => report.reportKind === 'integrated'),
    [reports],
  )

  const selectedReports = useMemo(
    () => integrationCandidates.filter((report) => selectedReportIds.includes(report.id)),
    [integrationCandidates, selectedReportIds],
  )

  const selectedScopes = useMemo(
    () => new Set(selectedReports.map((report) => reportScopeKey(report)).filter(Boolean)),
    [selectedReports],
  )

  const mixedScopes = selectedReports.length >= 2 && selectedScopes.size > 1

  const plan = useMemo(() => {
    if (!uploaded || !selection) return null
    return planReading(uploaded.messages, selection.model, { providerId: selection.providerId })
  }, [uploaded, selection])

  async function handleFile(file: File | null) {
    setUploadError(null)
    setUploaded(null)
    setConsent(false)
    setCurrent(null)
    if (!file) return
    const task = beginTask({
      key: 'file-analysis-input',
      kind: '文件导入',
      stage: '解析分析文件',
      path: '/analysis?mode=manage',
      platform,
    })
    if (!task) {
      setUploadError('已有文件正在处理，请在任务中心查看。')
      return
    }
    setCreating(true)
    const accessToken = token
    try {
      if (!accessToken) throw new Error('请先连接本机服务')
      const raw = await file.text()
      const parsed = parseChatFile(file.name, raw)
      const messages = sortByTime(parsed.messages)
      if (messages.length === 0) {
        throw new Error('没有从文件中解析出聊天消息。请确认文件包含时间、说话人和正文。')
      }
      if (messages.length < MIN_ANALYSIS_MESSAGES) {
        throw new Error(
          `有效消息仅 ${messages.length} 条，少于 ${MIN_ANALYSIS_MESSAGES} 条的最低要求。`,
        )
      }
      const checksum = await checksumOf(file.name, raw)
      const nextFocus = normalizeFocusInput(focus)
      const focusKey = nextFocus

      // Exact session fingerprints below include the parsed slice, model and instructions.
      const uploadedInfo: UploadedFile = {
        name: file.name,
        messages,
        warnings: parsed.warnings,
        checksum,
        chars: messages.reduce((sum, message) => sum + message.text.length, 0),
        tokens: estimateMessagesTokens(messages),
      }
      setUploaded(uploadedInfo)

      // 指定了项目就归入该项目；否则按文件校验值创建或复用项目。
      // 拆分依据必须是真正用于分析的模型；界面选择尚未就绪时，退回本机已保存的默认分析模型。
      const fallback = selection ? null : await resolveAnalysisProvider().catch(() => null)
      const planModel = selection
        ? { providerId: selection.providerId, model: selection.model }
        : fallback
          ? { providerId: fallback.config.providerId, model: fallback.model }
          : null
      if (!planModel) {
        throw new Error('请先在模型管理中保存 API Key 并选择模型，再上传文件。')
      }

      let project =
        projects.find((item) => item.id === activeProjectId) ??
        projects.find((item) => item.fileChecksum === checksum) ??
        null
      if (!project) {
        const created = await createProject(accessToken, {
          title: file.name,
          fileChecksum: checksum,
        })
        project = created.item
      }
      const projectRecord: AnalysisProject = project
      setProjects((previous) => [
        ...previous.filter((item) => item.id !== projectRecord.id),
        projectRecord,
      ])
      setActiveProjectId(projectRecord.id)

      task.patch({ stage: '保存分析批次', model: planModel.model })
      const ranges = planReading(messages, planModel.model, {
        providerId: planModel.providerId,
      }).ranges
      const safeRanges = ranges.length > 0 ? ranges : [{ from: 0, to: messages.length, tokens: 0 }]
      const fileProfile = await analysisProfile([
        planModel.providerId,
        planModel.model,
        thinkingLevel,
        focusKey,
      ])
      const createdSessions: AnalysisSession[] = []
      for (let index = 0; index < safeRanges.length; index += 1) {
        const range = safeRanges[index]
        if (!range) continue
        const slice = messages.slice(range.from, range.to)
        const title =
          safeRanges.length > 1
            ? `${file.name} · 第 ${index + 1}/${safeRanges.length} 批`
            : file.name
        const result = await createSession(accessToken, {
          source: 'file',
          projectId: projectRecord.id,
          batchIndex: index,
          batchTotal: safeRanges.length,
          fileName: file.name,
          fileChecksum: checksum,
          rangeFrom: range.from,
          rangeTo: range.to,
          rangeFirstAt: slice[0]?.timestamp ?? null,
          rangeLastAt: slice[slice.length - 1]?.timestamp ?? null,
          title,
          fingerprint:
            'file:v3:' +
            fileProfile +
            ':' +
            (await digest([
              projectRecord.id,
              checksum,
              index,
              range.from,
              range.to,
              slice,
              focusKey,
              planModel.providerId,
              planModel.model,
              thinkingLevel,
            ])),
          focus: nextFocus,
          messages: slice,
          messageTotal: slice.length,
          messageChars: slice.reduce((sum, message) => sum + message.text.length, 0),
          provider: planModel.providerId,
          model: planModel.model,
          contactName: file.name,
          conversationTitle: file.name,
        })
        createdSessions.push(result.item)
        task.patch({ progress: createdSessions.length + ' / ' + safeRanges.length + ' 批' })
      }
      setSessions((previous) => {
        const merged = previous ? [...previous] : []
        for (const item of createdSessions) {
          if (!merged.some((entry) => entry.id === item.id)) merged.push(item)
        }
        return merged
      })
      setCurrent(
        createdSessions.find((item) => item.status !== 'completed') ?? createdSessions[0] ?? null,
      )
      const first = createdSessions.find((s) => s.status !== 'completed') ?? createdSessions[0]
      task.finish('completed', {
        stage: '已保存分析记录',
        detail: '共 ' + createdSessions.length + ' 批，可手动选择分析。',
        path: '/analysis?mode=manage&session=' + encodeURIComponent(first!.id),
      })
      void refresh().catch(() => setUploadError('已保存，请重新进入项目查看。'))
    } catch (cause) {
      task.finish(
        'failed',
        { detail: cause instanceof Error ? cause.message : '读取文件失败' },
        cause,
      )
      setUploadError(cause instanceof Error ? cause.message : '读取文件失败')
    } finally {
      setCreating(false)
    }
  }

  async function resolveProvider() {
    const resolved = await resolveSelection(selection)
    if (!resolved) {
      toast.show({
        title: '所选模型不可用，请先在模型管理中确认已保存 API Key 并选择受支持的模型',
        tone: 'warn',
      })
      return null
    }
    return resolved
  }

  async function analyzeBatch(session: AnalysisSession) {
    if (session.status === 'completed') {
      if (session.reportId) await viewReport(session.reportId)
      return
    }
    if (
      media.mode === 'media' &&
      session.contactId &&
      (media.imageCount === 0 || !media.visionModelKey)
    ) {
      toast.show({
        title: '尚未提取图片或未选择视觉模型，无法进行图片分析；请先在导入页完成媒体提取',
        tone: 'warn',
      })
      return
    }
    const provider = await resolveProvider()
    if (!provider) return
    setCurrent(session)
    setStarting(true)
    try {
      await runner.run(session, provider, session.status === 'saving' ? 'save' : 'auto')
      const lists = await refresh().catch(() => undefined)
      // 完成后只定位到下一批，不自动发起请求。
      if (
        lists &&
        session.projectId &&
        lists.sessionList.some((s) => s.id === session.id && s.status === 'completed')
      ) {
        const next = lists.sessionList
          .filter(
            (item) =>
              item.projectId === session.projectId &&
              item.id !== session.id &&
              item.status !== 'completed',
          )
          .sort((a, b) => (a.batchIndex ?? 0) - (b.batchIndex ?? 0))[0]
        if (next) setCurrent((prev) => (prev?.id === session.id ? next : prev))
      }
    } finally {
      setStarting(false)
    }
  }

  async function handleContinue() {
    if (!current) return
    const provider = await resolveProvider()
    if (!provider) return
    const action = current.status === 'saving' ? 'save' : 'read'
    setStarting(true)
    try {
      await runner.run(current, provider, action)
      await refresh().catch(() => toast.show({ title: '请重新打开项目刷新进度', tone: 'warn' }))
    } finally {
      setStarting(false)
    }
  }

  async function handleResumeSave() {
    if (!current) return
    const provider = await resolveProvider()
    if (!provider) return
    setStarting(true)
    try {
      await runner.run(current, provider, 'save')
      await refresh().catch(() => toast.show({ title: '请重新打开项目刷新进度', tone: 'warn' }))
    } finally {
      setStarting(false)
    }
  }

  async function handleGenerate() {
    if (!current) return
    if (
      media.mode === 'media' &&
      current.contactId &&
      (media.imageCount === 0 || !media.visionModelKey)
    ) {
      toast.show({
        title: '尚未提取图片或未选择视觉模型，无法进行图片分析；请先在导入页完成媒体提取',
        tone: 'warn',
      })
      return
    }
    const provider = await resolveProvider()
    if (!provider) return
    setStarting(true)
    try {
      await runner.run(current, provider, 'report')
      await refresh().catch(() => toast.show({ title: '请重新打开项目刷新进度', tone: 'warn' }))
    } finally {
      setStarting(false)
    }
  }

  async function selectBatch(id: string) {
    const accessToken = requireToken()
    const full = await getSession(accessToken, id)
    setCurrent(full)
    setConsent(false)
  }

  function selectProject(id: string | null) {
    setActiveProjectId(id)
    setUploaded(null)
    setConsent(false)
    const first = id
      ? ((sessions ?? [])
          .filter((item) => item.projectId === id)
          .sort((a, b) => (a.batchIndex ?? 0) - (b.batchIndex ?? 0))
          .find((item) => item.status !== 'completed') ?? null)
      : null
    setCurrent(first)
  }

  async function viewReport(reportId: string) {
    const saved = await loadSavedReport(requireToken(), reportId)
    if (!saved) return
    const session = (sessions ?? []).find((item) => item.reportId === reportId)
    openReportContent(saved.content, {
      contactId: saved.contactId ?? session?.contactId ?? null,
      name: session?.contactName ?? saved.title,
      platform: session?.source === 'file' ? 'file' : null,
      isGroup: session?.isGroup,
      focus: session?.focus ?? null,
    })
  }

  function toggleReport(id: string) {
    setSelectedReportIds((previous) =>
      previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id],
    )
  }

  async function handleIntegrate() {
    const selected = selectedReports
    if (selected.length < 2) return
    const scopes = new Set(selected.map((report) => reportScopeKey(report)).filter(Boolean))
    if (scopes.size !== 1) {
      setIntegrateError({
        stage: '整合',
        kind: 'http',
        title: '不能跨联系人/项目整合',
        detail: '请只选择同一联系人或同一分析项目下的报告；不同关系的报告不会被自动混合。',
        snippet: '',
        recoverable: true,
        diagnostics: null,
      })
      return
    }
    const common = selected[0] as CloudReport
    const provider = await resolveProvider()
    if (!provider) return
    const controller = new AbortController()
    const accessToken = requireToken()
    const task = beginTask({
      key:
        'merge:' +
        selected
          .map((s) => s.id)
          .sort()
          .join(','),
      name: common.title,
      model: provider.model,
      kind: '报告整合',
      contactId: common.contactId,
      platform,
      stage: '准备整合',
      path: '/analysis?mode=integrate',
      progress: selected.length + ' 份报告',
      stop: () => {
        controller.abort()
        task?.patch({ control: 'stopping' })
      },
    })
    if (!task) {
      toast.show({ title: '这些报告已在整合，请在任务中心查看。', tone: 'info' })
      return
    }
    setIntegrating(true)
    setIntegrateError(null)
    setIntegratePhase(null)
    try {
      await task.wait(controller.signal)
      const inputs: IntegrationReportInput[] = selected.map((report) => ({
        id: report.id,
        title: report.title,
        content: report.content as CloudReportContent,
        createdAt: report.createdAt,
      }))
      // 保存归属：优先沿用所选报告共同的项目；联系人报告可只带 contactId。
      const sameProjectId = selected.every(
        (report) => report.projectId !== null && report.projectId === common.projectId,
      )
      const projectId = sameProjectId
        ? common.projectId
        : activeProject && activeProject.contactId && activeProject.contactId === common.contactId
          ? activeProject.id
          : null
      const scopeTitle =
        activeProject && (!common.contactId || activeProject.contactId === common.contactId)
          ? activeProject.title
          : common.title || '关系分析'
      const generated = await integrateReports({
        signal: controller.signal,
        reuseScope: {
          token: accessToken,
          contactId: common.contactId,
          context: ['project', projectId, common.conversationId, focus],
        },
        focus: distillFocus(focus),
        provider,
        reports: inputs,
        projectTitle: scopeTitle,
        thinkingLevel,
        onPhase: (phase, done, total) => {
          const stage =
            phase === 'merge' ? '正在分组整合 ' + (done + 1) + '/' + total : '正在生成最终整合报告'
          task.patch({ stage })
          setIntegratePhase(stage)
        },
      })
      controller.signal.throwIfAborted()
      task.patch({ stage: '保存整合报告', stop: undefined })
      const saved = await saveReport(accessToken, {
        projectId,
        contactId: common.contactId ?? null,
        conversationId: common.conversationId ?? null,
        title: `${scopeTitle} · 整合关系报告`.slice(0, 300),
        content: generated.report,
        modelProvider: provider.config.providerId,
        modelName: provider.model,
        reportKind: 'integrated',
        sourceReportIds: inputs.map((item) => item.id),
      })
      task.finish('completed', {
        stage: '已保存整合报告',
        path: '/analysis?report=' + encodeURIComponent(saved.id),
      })
      setSelectedReportIds([])
      setIntegrateOpen(false)
      void refresh().catch(() =>
        toast.show({ title: '已保存，请重新打开档案刷新列表', tone: 'warn' }),
      )
    } catch (cause) {
      task.finish(
        controller.signal.aborted ? 'cancelled' : 'failed',
        {
          detail: controller.signal.aborted
            ? '已停止'
            : cause instanceof Error
              ? cause.message
              : '请核对整合记录',
        },
        cause,
      )
      if (controller.signal.aborted) return
      setIntegrateError(
        describeAnalysisFailure(cause) ?? {
          stage: '整合',
          kind: 'http',
          title: '整合失败',
          detail: cause instanceof Error ? cause.message : '未知错误',
          snippet: '',
          recoverable: false,
          diagnostics: null,
        },
      )
    } finally {
      setIntegrating(false)
      setIntegratePhase(null)
    }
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

  const busy = runner.running || starting || creating
  const canIntegrate = selectedReports.length >= 2 && selectedScopes.size === 1 && !integrating

  // 分析入口当前选中的对象：优先看项目归属，其次看正在处理的批次。
  const entryIdentity = identityOf({
    contactId: activeProject?.contactId ?? current?.contactId ?? null,
    name: current?.contactName ?? activeProject?.title ?? null,
    platform: current?.source === 'file' ? 'file' : null,
    isGroup: current?.isGroup,
  })
  const currentIdentity = identityOf({
    contactId: current?.contactId ?? null,
    name: current?.contactName ?? current?.title ?? null,
    platform: current?.source === 'file' ? 'file' : null,
    isGroup: current?.isGroup,
  })

  return (
    <>
      <div
        className={
          integrateOnly
            ? 'mx-auto max-w-4xl'
            : 'grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]'
        }
      >
        {!integrateOnly && (
          <Card className="flex flex-col gap-4 p-5">
            <SectionHeading
              level={3}
              title="上传聊天文件"
              description="支持微信、QQ 等导出的 TXT / JSON / JSONL / HTML。超出单次容量时自动拆分为多个批次。"
            />

            {entryIdentity ? (
              <div className="surface-plain flex items-center gap-3 rounded-lg p-3">
                <ContactAvatar
                  name={entryIdentity.name}
                  avatarUrl={entryIdentity.avatarUrl ?? null}
                  platform={entryIdentity.platform ?? null}
                  size="lg"
                  ring
                  showPlatformBadge
                  isGroup={entryIdentity.isGroup}
                />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-[13px] font-medium text-ink">
                    {entryIdentity.name}
                  </span>
                  <span className="text-[11px] text-ink-muted">
                    {entryIdentity.platform
                      ? (PLATFORM_LABELS[entryIdentity.platform] ?? '未知来源')
                      : '未知来源'}
                    {entryIdentity.isGroup ? ' · 群聊' : ''}
                  </span>
                </div>
              </div>
            ) : null}

            <label className="flex flex-col gap-1 text-[11px] text-ink-muted">
              归入分析项目
              <Select
                value={activeProjectId ?? ''}
                disabled={busy}
                onChange={(event) => selectProject(event.target.value || null)}
                className="h-auto px-2.5 py-1.5 text-[12px]"
              >
                <option value="">新项目（按文件自动创建）</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.title}
                  </option>
                ))}
              </Select>
            </label>

            <FocusInput
              value={focus}
              onChange={(value) => {
                setFocus(value)
                saveFocusDraft(value)
              }}
              disabled={busy}
            />

            <input
              type="file"
              accept=".txt,.json,.jsonl,.ndjson,.html,.htm,.log"
              disabled={busy}
              onChange={(event) => void handleFile(event.target.files?.[0] ?? null)}
              className="w-full rounded-md border border-line bg-surface px-3 py-2 text-[12px] text-ink-soft file:mr-3 file:rounded file:border-0 file:bg-accent-soft file:px-2 file:py-1 file:text-accent"
            />

            {uploadError ? (
              <p role="alert" className="text-[12px] text-danger">
                {uploadError}
              </p>
            ) : null}

            {uploaded ? (
              <>
                <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
                  <Metric
                    label="消息条数"
                    value={uploaded.messages.length.toLocaleString('zh-CN')}
                  />
                  <Metric label="文本长度" value={`${uploaded.chars.toLocaleString('zh-CN')} 字`} />
                  <Metric
                    label="预计输入 Token"
                    value={`约 ${uploaded.tokens.toLocaleString('zh-CN')}`}
                  />
                  <Metric
                    label="处理方式"
                    value={
                      plan ? (plan.singleShot ? '一次分析' : `${plan.ranges.length} 个批次`) : '—'
                    }
                  />
                </div>
                {uploaded.warnings.length > 0 ? (
                  <ul className="list-disc space-y-1 pl-5 text-[11px] text-warn">
                    {uploaded.warnings.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ) : null}

                <ModelSelect
                  options={options}
                  selection={selection}
                  onChange={setSelection}
                  disabled={busy}
                  hint="上传时按当前模型容量判断是否需要拆分；更换模型只影响之后的分析请求。"
                />

                <ThinkingLevelSelect
                  providerId={selection?.providerId}
                  model={selection?.model}
                  level={thinkingLevel}
                  onChange={setThinkingLevel}
                  disabled={busy}
                />

                <label className="flex items-start gap-2 text-[12px] leading-relaxed text-ink-soft">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={consent}
                    onChange={(event) => setConsent(event.target.checked)}
                  />
                  我同意把这份聊天文件的内容发送给所选模型，用于生成关系分析报告。
                </label>
              </>
            ) : (
              <p className="text-[12px] text-ink-muted">
                选择文件后会显示消息条数、文本长度与预计 Token；未点击开始前不会调用模型。
              </p>
            )}

            {current ? (
              <>
                {current.contactId ? (
                  <AnalysisMaterialSelect
                    value={media.mode}
                    onChange={media.setMode}
                    imageCount={media.imageCount}
                    visionModels={media.visionOptions}
                    visionModelKey={media.visionModelKey}
                    onVisionModelChange={media.setVisionModelKey}
                    disabled={busy}
                    busy={busy}
                    notice={media.notice}
                    progressText={
                      media.progress
                        ? `图片理解进度：${media.progress.done}/${media.progress.total}（缓存复用 ${media.progress.cached}）`
                        : null
                    }
                  />
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="md"
                    disabled={
                      busy ||
                      !consent ||
                      !selection ||
                      current.status === 'completed' ||
                      current.status === 'synthesizing' ||
                      current.status === 'saving'
                    }
                    onClick={() => void analyzeBatch(current)}
                  >
                    {busy
                      ? '正在处理…'
                      : current.status === 'failed' ||
                          current.status === 'paused' ||
                          current.status === 'stopped'
                        ? (current.batchTotal ?? 1) > 1
                          ? '继续本批'
                          : '继续分析'
                        : (current.batchTotal ?? 1) > 1
                          ? '分析本批'
                          : '开始分析'}
                  </Button>
                  {current.status === 'completed' && current.reportId ? (
                    <Button
                      variant="secondary"
                      size="md"
                      onClick={() => void viewReport(current.reportId as string)}
                    >
                      查看{(current.batchTotal ?? 1) > 1 ? '本批' : ''}报告
                    </Button>
                  ) : null}
                </div>

                <SessionStatusCard
                  session={current}
                  phase={runner.phase}
                  running={busy}
                  error={runner.error}
                  control={runner.control}
                  canPause={runner.phase?.kind === 'reading'}
                  canStop={runner.canStop}
                  contact={currentIdentity}
                  onPause={runner.pause}
                  onStop={() => runner.stop(current)}
                  onContinue={() => void handleContinue()}
                  onGenerate={() => void handleGenerate()}
                  onViewReport={
                    current.reportId ? () => void viewReport(current.reportId as string) : undefined
                  }
                  onResumeSave={() => void handleResumeSave()}
                />
              </>
            ) : null}
          </Card>
        )}

        <div className="flex flex-col gap-5">
          {!integrateOnly && (
            <Card className="flex flex-col gap-3 p-5">
              <SectionHeading
                level={3}
                title="分析项目与批次"
                description="上传记录与进度保存在服务端；失败批次可单独恢复，不影响其他批次。"
              />
              {projects.length === 0 ? (
                <p className="text-[12px] text-ink-muted">还没有分析项目，上传文件后会自动创建。</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {projects.slice(0, 8).map((project) => (
                    <Button
                      key={project.id}
                      size="sm"
                      variant={project.id === activeProjectId ? 'secondary' : 'ghost'}
                      onClick={() => selectProject(project.id)}
                    >
                      {project.title}
                    </Button>
                  ))}
                </div>
              )}

              {activeProject ? (
                <>
                  <p className="text-[11px] text-ink-muted">
                    {activeProject.title} ·{' '}
                    {batches.length > 1
                      ? `已完成 ${completedBatches.length}/${batches.length} 批`
                      : completedBatches.length > 0
                        ? '已完成分析'
                        : '待分析'}{' '}
                    · 更新于 {formatDateTime(activeProject.updatedAt)}
                  </p>
                  {batches.length === 0 ? (
                    <p className="text-[12px] text-ink-muted">该项目下还没有批次。</p>
                  ) : (
                    <ul className="flex flex-col gap-2">
                      {batches.map((batch, index) => (
                        <li
                          key={batch.id}
                          data-selected={current?.id === batch.id}
                          className="option-card flex flex-col gap-1.5 px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="truncate text-[12px] font-medium text-ink">
                              {(batch.batchTotal ?? 1) > 1
                                ? `第 ${(batch.batchIndex ?? index) + 1} 批 / ${batch.batchTotal}`
                                : '完整记录'}
                            </span>
                            <Badge
                              tone={
                                batch.status === 'completed'
                                  ? 'success'
                                  : batch.status === 'failed'
                                    ? 'warn'
                                    : 'accent'
                              }
                              dot
                            >
                              {STATUS_LABEL[batch.status] ?? batch.status}
                            </Badge>
                          </div>
                          <p className="text-[10px] text-ink-muted">
                            {formatRange(batch.rangeFirstAt, batch.rangeLastAt)} · 消息{' '}
                            {batch.rangeFrom ?? 0}–{batch.rangeTo ?? batch.messageTotal}（
                            {batch.messageTotal} 条）
                            {batch.model ? ` · ${batch.model}` : ''}
                          </p>
                          <div className="flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={busy}
                              onClick={() => void analyzeBatch(batch)}
                            >
                              {batch.status === 'completed'
                                ? '查看报告'
                                : batch.status === 'failed' ||
                                    batch.status === 'paused' ||
                                    batch.status === 'stopped'
                                  ? (batch.batchTotal ?? 1) > 1
                                    ? '恢复本批'
                                    : '恢复分析'
                                  : (batch.batchTotal ?? 1) > 1
                                    ? '分析本批'
                                    : '开始分析'}
                            </Button>
                            {batch.status !== 'completed' ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                onClick={() => void selectBatch(batch.id)}
                              >
                                查看进度
                              </Button>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : null}
            </Card>
          )}

          <Card className="flex flex-col gap-3 p-5">
            <SectionHeading
              level={3}
              title="多报告整合"
              description="选择两份以上已完成报告，整合只读取报告内容与证据索引，不重新读取聊天记录。"
            />
            {integrationCandidates.length === 0 ? (
              <p className="text-[12px] text-ink-muted">
                还没有可整合的历史报告。至少需要两份已完成、属于同一联系人或同一分析项目的报告。
              </p>
            ) : (
              <>
                <div className="option-group">
                  <LiquidIndicator value={selectedReportIds.join(',')} />
                  <ul className="flex flex-col gap-2">
                    {integrationCandidates.map((report) => {
                      const identity = identityOf({
                        contactId: report.contactId,
                        name: report.title,
                      })
                      return (
                        <li
                          key={report.id}
                          data-selected={selectedReportIds.includes(report.id)}
                          className="option-card flex items-start gap-2 px-3 py-2 text-[11px] text-ink-soft"
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5"
                            checked={selectedReportIds.includes(report.id)}
                            onChange={() => toggleReport(report.id)}
                          />
                          {identity ? (
                            <ContactAvatar
                              name={identity.name}
                              avatarUrl={identity.avatarUrl ?? null}
                              platform={identity.platform ?? null}
                              size="sm"
                              showPlatformBadge
                              isGroup={identity.isGroup}
                            />
                          ) : null}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-ink">{report.title}</span>
                            <span className="text-[10px] text-ink-muted">
                              {formatDateTime(report.createdAt)}
                              {report.modelName ? ` · ${report.modelName}` : ''}
                            </span>
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              openReportContent(report.content, {
                                contactId: report.contactId,
                                name: report.title,
                                focus: focusOfReport(report.id),
                              })
                            }
                          >
                            查看
                          </Button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
                <Button
                  variant="primary"
                  size="md"
                  className="self-start"
                  disabled={!canIntegrate || integrating}
                  onClick={() => {
                    setIntegrateError(null)
                    setIntegrateOpen(true)
                  }}
                >
                  整合所选 {selectedReports.length} 份报告
                </Button>
                {selectedReports.length === 1 ? (
                  <p className="text-[11px] text-ink-muted">
                    已选择 1 份报告，至少再选择 1 份同一联系人或同一分析项目的报告。
                  </p>
                ) : null}
                {mixedScopes ? (
                  <p className="text-[11px] text-warn">
                    已选报告来自不同联系人/分析项目，不能混合整合；请取消其中一部分后再试。
                  </p>
                ) : null}
              </>
            )}

            {integratedReports.length > 0 ? (
              <div className="flex flex-col gap-2 border-t border-line pt-3">
                <p className="text-[11px] font-medium text-ink-soft">已生成的整合报告</p>
                {integratedReports.map((report) => {
                  const identity = identityOf({ contactId: report.contactId, name: report.title })
                  return (
                    <div key={report.id} className="flex items-center gap-2">
                      {identity ? (
                        <ContactAvatar
                          name={identity.name}
                          avatarUrl={identity.avatarUrl ?? null}
                          platform={identity.platform ?? null}
                          size="sm"
                          showPlatformBadge
                          isGroup={identity.isGroup}
                        />
                      ) : null}
                      <span className="min-w-0 flex-1 truncate text-[11px] text-ink">
                        {report.title}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          openReportContent(report.content, {
                            contactId: report.contactId,
                            name: report.title,
                            focus: focusOfReport(report.id),
                          })
                        }
                      >
                        查看
                      </Button>
                    </div>
                  )
                })}
              </div>
            ) : null}
          </Card>

          {!integrateOnly && (
            <Card id="report-history" className="flex scroll-mt-20 flex-col gap-3 p-5">
              <SectionHeading
                level={3}
                title="历史报告"
                description="每次分析都会保存为独立记录。"
              />
              {reports.length === 0 ? (
                <p className="text-[12px] text-ink-muted">还没有保存的报告。</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {reports.slice(0, 10).map((report) => {
                    const identity = identityOf({ contactId: report.contactId, name: report.title })
                    return (
                      <li
                        key={report.id}
                        className="flex flex-col gap-1 rounded-md border border-line bg-surface px-3 py-2"
                      >
                        <div className="flex items-center gap-2">
                          {identity ? (
                            <ContactAvatar
                              name={identity.name}
                              avatarUrl={identity.avatarUrl ?? null}
                              platform={identity.platform ?? null}
                              size="sm"
                              showPlatformBadge
                              isGroup={identity.isGroup}
                            />
                          ) : null}
                          <span className="min-w-0 flex-1 truncate text-[12px] text-ink">
                            {report.title}
                          </span>
                          {report.reportKind === 'integrated' ? (
                            <Badge tone="accent">整合</Badge>
                          ) : null}
                        </div>
                        <p className="text-[10px] text-ink-muted">
                          {formatDateTime(report.createdAt)}
                          {report.modelName ? ` · ${report.modelName}` : ''}
                        </p>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="self-start"
                          onClick={() =>
                            openReportContent(report.content, {
                              contactId: report.contactId,
                              name: report.title,
                              focus: focusOfReport(report.id),
                            })
                          }
                        >
                          查看报告
                        </Button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </Card>
          )}
        </div>
      </div>

      {runner.error ? (
        <Card className="mt-4 p-4">
          <FailureNotice error={runner.error} />
        </Card>
      ) : null}

      <Dialog
        open={integrateOpen}
        onClose={() => {
          if (!integrating) setIntegrateOpen(false)
        }}
        title="整合关系报告"
        description="只整合已保存的报告内容，不重新读取聊天记录。"
        size="md"
        footer={
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={integrating}
              onClick={() => setIntegrateOpen(false)}
            >
              取消
            </Button>
            <Button size="sm" disabled={integrating} onClick={() => void handleIntegrate()}>
              {integrating ? (integratePhase ?? '正在整合…') : '确认整合'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-[12px] text-ink-soft">
          <p>整合 {selectedReportIds.length} 份报告会产生额外 token 费用；原始报告保持不变。</p>
          <FocusInput
            value={focus}
            onChange={(value) => {
              setFocus(value)
              saveFocusDraft(value)
            }}
            disabled={integrating}
          />
          <ThinkingLevelSelect
            providerId={selection?.providerId}
            model={selection?.model}
            level={thinkingLevel}
            onChange={setThinkingLevel}
            disabled={integrating}
          />
          <p className="text-[11px] text-ink-muted">
            使用当前模型：
            {selection
              ? (() => {
                  const option = options.find(
                    (item) =>
                      item.providerId === selection.providerId && item.model === selection.model,
                  )
                  return option ? `${option.providerName} · ${option.model}` : selection.model
                })()
              : '未选择'}
          </p>
          <ul className="list-disc space-y-1 pl-5 text-[11px] text-ink-muted">
            {selectedReports.map((report) => (
              <li key={report.id}>{report.title}</li>
            ))}
          </ul>
          {integrateError ? <FailureNotice error={integrateError} /> : null}
        </div>
      </Dialog>

      <Dialog open={reportOpen} onClose={() => setReportOpen(false)} title="关系分析报告" size="lg">
        {viewing ? (
          <CloudReportView
            content={viewing}
            ownerId={viewingMeta?.contactId}
            identity={viewingMeta?.identity ?? null}
            focus={viewingMeta?.focus ?? null}
            onViewEvidence={viewingMeta?.contactId ? setEvidenceIds : undefined}
            history={reports.filter(
              (report) =>
                Boolean(viewingMeta?.contactId) && report.contactId === viewingMeta?.contactId,
            )}
          />
        ) : null}
      </Dialog>
      <EvidenceDialog
        contactId={viewingMeta?.contactId}
        conversationId={viewing?.scope?.conversationId}
        open={evidenceIds.length > 0}
        ids={evidenceIds}
        onClose={() => setEvidenceIds([])}
      />
    </>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-line bg-surface-muted/60 px-2.5 py-2">
      <p className="text-[10px] text-ink-muted">{label}</p>
      <p className="text-ink tabular-nums">{value}</p>
    </div>
  )
}
