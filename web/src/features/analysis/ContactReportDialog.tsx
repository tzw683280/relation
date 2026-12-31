import { useTasks, active as isActive } from '@/features/tasks/tasks'
import { analysisProfile } from './cloud-analysis'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { requireToken, useAuthStore } from '@/features/auth/store'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import { fetchMemoryContext } from '@/features/memory/api'
import { autoUpdateMemories } from '@/features/memory/extract'
import type { CloudContactOverview } from '@/features/import/cloud'
import type { CloudReportContent } from '@/features/analysis/cloud-analysis'
import {
  loadSavedReport,
  MIN_ANALYSIS_MESSAGES,
  type EngineResult,
} from '@/features/analysis/engine'
import {
  createSession,
  getContactCoverage,
  getSession,
  listSessions,
  type AnalysisSession,
  type ContactAnalysisRange,
  type ContactCoverage,
} from '@/features/analysis/sessions'
import { CloudReportView } from '@/features/analysis/CloudReportView'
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
  loadFocusDraft,
  normalizeFocusInput,
  saveFocusDraft,
  type AnalysisFocusInput,
} from '@/features/analysis/focus'
import { useThinkingLevel } from '@/features/analysis/thinking-preference'
import { useSessionRunner, type RunnerAction } from '@/features/analysis/useSessionRunner'
import { AnalysisMaterialSelect } from '@/features/media/MediaOptions'
import { useAnalysisMedia } from '@/features/media/useAnalysisMedia'
import { sha256Hex } from '@/lib/vault/crypto'
import { Button } from '@/components/ui/Button'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { EvidenceDialog } from '@/features/evidence/EvidenceDialog'
import { Dialog } from '@/components/ui/Dialog'
import { Input } from '@/components/ui/Input'
import { useToast } from '@/components/ui/Toast'

const PLATFORM_LABELS: Record<string, string> = {
  wechat: '微信',
  qq: 'QQ',
  file: '文件导入',
}

function localInput(iso?: string): string {
  const date = iso ? new Date(iso) : null
  if (!date || !Number.isFinite(date.getTime())) return ''
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

/**
 * 联系人详情里的「生成关系报告」。
 * 本地核对分析覆盖后，按模型上下文容量决定一次分析或分段阅读。
 * 任务输入和阅读进度保存在本机，刷新后可以继续。
 */
export function ContactReportDialog({
  open,
  contact,
  onClose,
  onCompleted,
  initialRange,
  requestedSession,
}: {
  requestedSession?: string | null
  open: boolean
  contact: CloudContactOverview | null
  onClose: () => void
  onCompleted?: () => void
  initialRange?: ContactAnalysisRange
}) {
  const toast = useToast()
  const user = useAuthStore((state) => state.user)
  const { options, selection, setSelection } = useModelOptions()
  const [thinkingLevel, setThinkingLevel] = useThinkingLevel(user?.id)
  const [focus, setFocus] = useState<AnalysisFocusInput>(() => loadFocusDraft())
  const [coverage, setCoverage] = useState<ContactCoverage | null>(null)
  const [start, setStart] = useState(() => localInput(initialRange?.start))
  const [end, setEnd] = useState(() => localInput(initialRange?.end))
  const [loadError, setLoadError] = useState<string | null>(null)
  const [session, setSession] = useState<AnalysisSession | null>(null)
  const [profileKey, setProfileKey] = useState('')
  const [consent, setConsent] = useState(false)
  const [starting, setStarting] = useState(false)
  const [viewing, setViewing] = useState<CloudReportContent | null>(null)
  const [evidenceIds, setEvidenceIds] = useState<string[]>([])
  const [reportOpen, setReportOpen] = useState(false)
  const launching = useRef(false)

  const range = useMemo<ContactAnalysisRange>(
    () => ({
      conversationId: initialRange?.conversationId,
      start:
        start && start === localInput(initialRange?.start)
          ? initialRange?.start
          : start
            ? new Date(start).toISOString()
            : undefined,
      end:
        end && end === localInput(initialRange?.end)
          ? initialRange?.end
          : end
            ? new Date(end).toISOString()
            : undefined,
    }),
    [start, end, initialRange?.conversationId, initialRange?.start, initialRange?.end],
  )

  const token = open ? safeToken() : ''
  // 图片分析是可选的独立增强；默认纯文本，不读取图片、不调用视觉模型。
  const media = useAnalysisMedia({ token, contactId: contact?.id ?? null })

  const profile = useMemo(
    () =>
      analysisProfile([
        selection?.providerId,
        selection?.model,
        thinkingLevel,
        normalizeFocusInput(focus),
        media.mode,
        media.mode === 'media' ? media.visionModelKey : null,
      ]),
    [selection, thinkingLevel, focus, media.mode, media.visionModelKey],
  )

  // 分析对象身份：头像只取该联系人自身地址，不做同名或跨平台匹配。
  const contactIdentity: ContactIdentity | null = contact
    ? {
        name: contact.displayName,
        avatarUrl: contact.avatarUrl,
        platform: contact.source,
        isGroup: contact.kind === 'group',
      }
    : null
  // 报告实际使用的重点来自服务端保存的任务；没有任务时退回当前草稿。
  const reportFocus = session?.focus ?? focus

  const handleCompleted = useCallback(
    (
      result: EngineResult,
      provider: ResolvedAnalysisProvider | undefined,
      action: RunnerAction,
    ) => {
      onCompleted?.()
      // 用户已经关闭界面时不再强制弹出报告窗口；分析结果已在服务端保存。

      // 分析完成后增量更新长期记忆：失败不影响报告与界面。
      if (token && contact)
        void profile
          .then((key) => getContactCoverage(token, contact.id, { ...range, profile: key }))
          .then(setCoverage)
          .catch(() => undefined)
      if (
        token &&
        contact &&
        provider &&
        result.reportId &&
        action !== 'save' &&
        result.analyzedMessageIds?.length
      ) {
        void autoUpdateMemories({
          token,
          provider,
          contactId: contact.id,
          contactName: contact.displayName,
          platform: contact.source,
          isGroup: contact.kind === 'group',
          trigger: 'analysis',
          sourceId: result.reportId,
          messageIds: result.analyzedMessageIds,
          thinkingLevel,
        }).catch(() => undefined)
      }
    },
    [onCompleted, token, contact, thinkingLevel, range, profile],
  )

  const runner = useSessionRunner({
    selected: session,
    contactId: contact?.id,
    range,
    token,
    thinkingLevel,
    mediaMode: media.mode,
    visionKey: media.visionModelKey,
    onSession: (next) => setSession(next),
    onCompleted: handleCompleted,
    resolveMemoryContext: async (current) => {
      if (!token || !current.contactId) return null
      try {
        const memory = await fetchMemoryContext(token, {
          kind: 'analysis',
          contactId: current.contactId,
          maxChars: 1400,
        })
        return memory?.text || null
      } catch {
        return null
      }
    },
    resolveImageContext: media.resolveImageContext,
  })

  useEffect(() => {
    if (!open || !contact) return
    let active = true
    const timer = window.setTimeout(() => {
      const live = () =>
        useTasks
          .getState()
          .items.find((t) => t.kind === '关系分析' && t.contactId === contact.id && isActive(t))
          ?.session
      setSession(live() ?? null)
      setViewing(null)
      setConsent(false)
      const access = requireToken()
      const load = requestedSession
        ? getSession(access, requestedSession).then((item) => {
            if (
              item.contactId !== contact.id ||
              item.id !== requestedSession ||
              item.source !== 'contact'
            )
              throw new Error('任务不属于该联系人。')
            return [item]
          })
        : listSessions(access, { contactId: contact.id, limit: 50 })
      void load
        .then((items) => {
          if (!active) return
          const scoped = items.filter(
            (item) => (item.conversationId ?? null) === (range.conversationId ?? null),
          )
          setSession(
            live() ?? scoped.find((item) => item.status !== 'completed') ?? scoped[0] ?? null,
          )
        })
        .catch((cause: unknown) => {
          if (active) setLoadError(cause instanceof Error ? cause.message : '读取分析进度失败')
        })
    }, 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [open, contact, range.conversationId, requestedSession])

  useEffect(() => {
    if (!open || !contact) return
    let active = true
    const timer = window.setTimeout(() => {
      setCoverage(null)
      setLoadError(null)
      void profile
        .then((key) => {
          if (active) setProfileKey(key)
          return getContactCoverage(requireToken(), contact.id, { ...range, profile: key })
        })
        .then((result) => {
          if (active) setCoverage(result)
        })
        .catch((cause: unknown) => {
          if (active) setLoadError(cause instanceof Error ? cause.message : '无法识别待分析消息')
        })
    }, 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [open, contact, range, profile])

  const busy = runner.running || starting
  const unfinished = session && session.status !== 'completed' ? session : null
  const matchingReport = session?.analysisProfile === profileKey
  const latestCoveredId =
    coverage?.pending === 0
      ? [...coverage.cursors]
          .filter((cursor) => cursor.sessionId)
          .sort((a, b) =>
            (b.lastSuccessfulAnalysisAt ?? '').localeCompare(a.lastSuccessfulAnalysisAt ?? ''),
          )[0]?.sessionId
      : null
  useEffect(() => {
    if (
      !open ||
      !token ||
      !contact ||
      !latestCoveredId ||
      busy ||
      unfinished ||
      session?.id === latestCoveredId
    )
      return
    let active = true
    void getSession(token, latestCoveredId)
      .then((item) => {
        if (active && item.contactId === contact.id && item.analysisProfile === profileKey)
          setSession(item)
      })
      .catch(() => {
        if (active) setLoadError('读取已完成任务失败，请从历史报告查看。')
      })
    return () => {
      active = false
    }
  }, [open, token, contact, latestCoveredId, busy, unfinished, session?.id, profileKey])
  const minimum = coverage?.historicalAnalyzed ? 1 : MIN_ANALYSIS_MESSAGES

  async function withContactLock(task: () => Promise<void>) {
    if (launching.current || !contact) return
    launching.current = true
    setStarting(true)
    setLoadError(null)
    try {
      if (navigator.locks) {
        await navigator.locks.request(
          `relation-analysis:${contact.id}`,
          { ifAvailable: true },
          async (lock) => {
            if (!lock) {
              toast.show({ title: '该联系人已有分析任务运行中', tone: 'warn' })
              return
            }
            await task()
          },
        )
      } else {
        await task()
      }
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : '无法启动分析任务')
    } finally {
      launching.current = false
      setStarting(false)
    }
  }

  async function providerForTask() {
    if (media.mode === 'media' && (media.imageCount === 0 || !media.visionModelKey)) {
      toast.show({ title: '请先提取图片并选择视觉模型，或使用纯文本分析', tone: 'warn' })
      return null
    }
    const provider = await resolveSelection(selection)
    if (!provider) toast.show({ title: '所选模型不可用，请检查模型配置', tone: 'warn' })
    return provider
  }

  async function runWith(target: AnalysisSession, action: RunnerAction) {
    await withContactLock(async () => {
      const current = await getSession(requireToken(), target.id)
      setSession(current)
      if (current.status === 'completed') return
      const provider = await providerForTask()
      if (provider)
        await runner.run(current, provider, current.status === 'saving' ? 'save' : action)
    })
  }

  async function createAndRun(mode: 'incremental' | 'full') {
    if (!contact || !consent) return
    if (mode === 'incremental' && coverage?.pending === 0) return
    await withContactLock(async () => {
      const accessToken = requireToken()
      const requested = {
        ...(mode === 'full' ? { conversationId: range.conversationId } : range),
        profile: await profile,
      }
      const current = await getContactCoverage(accessToken, contact.id, requested, mode)
      if (mode === 'incremental') setCoverage(current)
      const minimum =
        mode === 'incremental' && current.historicalAnalyzed > 0 ? 1 : MIN_ANALYSIS_MESSAGES
      if (current.pending < minimum) return
      if (current.pending > 50_000) {
        setLoadError('本批超过 50,000 条消息，请缩小选择范围后分批分析。')
        return
      }
      const provider = await providerForTask()
      if (!provider) return
      const digest = await sha256Hex(
        new TextEncoder().encode(
          JSON.stringify([
            requested,
            current.messageIds,
            normalizeFocusInput(focus),
            current.revision,
            provider.config.providerId,
            provider.model,
            thinkingLevel,
            media.mode,
            media.visionModelKey,
            'analysis-v4',
          ]),
        ),
      )
      const fingerprint = `contact:v2:${contact.id}:${digest}${mode === 'full' ? `:r${Date.now()}` : ''}`
      const result = await createSession(accessToken, {
        source: 'contact',
        contactId: contact.id,
        conversationId: requested.conversationId ?? null,
        title: `${contact.displayName} · 关系报告`,
        fingerprint,
        contactName: contact.displayName,
        conversationTitle: requested.conversationId ? contact.displayName : '全部会话',
        isGroup: contact.kind === 'group',
        rangeFirstAt: requested.start ? Date.parse(requested.start) : null,
        rangeLastAt: requested.end ? Date.parse(requested.end) : null,
        messageTotal: current.pending,
        messageChars: 0,
        provider: provider.config.providerId,
        model: provider.model,
        focus: normalizeFocusInput(focus),
        contactInput: {
          profile: requested.profile,
          messageIds: current.messageIds,
          historicalAnalyzed: current.historicalAnalyzed,
          mode,
        },
      })
      setSession(result.item)
      if (result.item.status !== 'completed') await runner.run(result.item, provider, 'auto')
    })
  }

  async function handleContinue() {
    if (!unfinished) return
    const action: RunnerAction =
      unfinished.status === 'saving'
        ? 'save'
        : unfinished.cursor >= unfinished.messageTotal && unfinished.messageTotal > 0
          ? 'report'
          : 'auto'
    await runWith(unfinished, action)
  }

  async function handleResumeSave() {
    if (unfinished) await runWith(unfinished, 'save')
  }

  async function handleGenerate() {
    if (unfinished) await runWith(unfinished, 'report')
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
        description="本机按消息 ID 识别已分析记录。确认后发送待分析消息和必要历史背景。"
        size="md"
      >
        {contactIdentity ? (
          <div className="surface-plain mb-4 flex items-center gap-3 rounded-lg p-3">
            <ContactAvatar
              name={contactIdentity.name}
              avatarUrl={contactIdentity.avatarUrl ?? null}
              platform={contactIdentity.platform ?? null}
              size="lg"
              ring
              showPlatformBadge
              isGroup={contactIdentity.isGroup}
            />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-[13px] font-medium text-ink">
                {contactIdentity.name}
              </span>
              <span className="text-[11px] text-ink-muted">
                {contactIdentity.platform
                  ? (PLATFORM_LABELS[contactIdentity.platform] ?? '未知来源')
                  : '未知来源'}
                {contactIdentity.isGroup ? ' · 群聊' : ''}
              </span>
            </div>
          </div>
        ) : null}
        <div className="mb-4 grid gap-2 sm:grid-cols-2">
          <div>
            <Input
              label="开始时间"
              type="datetime-local"
              value={start}
              disabled={busy}
              onChange={(event) => {
                setStart(event.target.value)
                setConsent(false)
              }}
            />
          </div>
          <div>
            <Input
              label="结束时间"
              type="datetime-local"
              value={end}
              disabled={busy}
              onChange={(event) => {
                setEnd(event.target.value)
                setConsent(false)
              }}
            />
          </div>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={busy || (!start && !end)}
            className="w-fit"
            onClick={() => {
              setStart('')
              setEnd('')
              setConsent(false)
            }}
          >
            全部时间
          </Button>
        </div>
        {loadError ? (
          <p role="alert" className="mb-3 text-xs text-danger">
            {loadError}
          </p>
        ) : null}
        {coverage === null ? (
          !loadError ? (
            <p role="status" className="text-xs text-ink-muted">
              正在本机核对消息覆盖…
            </p>
          ) : null
        ) : (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
              <Metric
                label="当前配置已分析"
                value={coverage.historicalAnalyzed.toLocaleString('zh-CN')}
              />
              <Metric label="范围内消息" value={coverage.total.toLocaleString('zh-CN')} />
              <Metric label="本次跳过" value={coverage.skipped.toLocaleString('zh-CN')} />
              <Metric label="待分析" value={coverage.pending.toLocaleString('zh-CN')} />
            </div>
            <p className="text-xs text-ink-muted">
              仅跳过当前模型、思考档位和分析重点下可核对的成功记录。旧任务缺少配置指纹时会重新计入待处理范围，请确认数量后开始。
            </p>
            {coverage.pending === 0 ? (
              <p role="status" className="rounded-md bg-surface-muted p-3 text-sm text-ink-soft">
                聊天记录没有新增内容，无需重复分析。
              </p>
            ) : null}

            <ModelSelect
              options={options}
              selection={selection}
              onChange={setSelection}
              disabled={busy}
              hint={
                unfinished && unfinished.memory.length > 0
                  ? '该任务已有阅读记忆，请选用原模型继续。更换模型时需创建新任务。'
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

            <FocusInput
              value={focus}
              onChange={(value) => {
                setFocus(value)
                saveFocusDraft(value)
              }}
              disabled={busy}
            />

            {coverage.pending > 0 && coverage.pending < minimum && !unfinished ? (
              <p className="text-xs text-warn">首次分析需要至少 {MIN_ANALYSIS_MESSAGES} 条记录。</p>
            ) : null}

            {session && (unfinished || matchingReport || !session.analysisProfile) ? (
              <>
                <SessionStatusCard
                  session={session}
                  phase={runner.phase}
                  running={busy}
                  error={runner.error}
                  control={runner.control}
                  canPause={runner.phase?.kind === 'reading'}
                  canStop={runner.canStop}
                  contact={contactIdentity}
                  onPause={runner.pause}
                  onStop={() => {
                    if (session) runner.stop(session)
                  }}
                  onContinue={() => void handleContinue()}
                  onGenerate={() => void handleGenerate()}
                  onViewReport={() => void openExistingReport()}
                  onResumeSave={() => void handleResumeSave()}
                />
              </>
            ) : null}

            <div className="flex flex-col gap-2">
              <label className="flex items-start gap-2 text-xs leading-relaxed text-ink-soft">
                <input
                  type="checkbox"
                  checked={consent}
                  disabled={busy}
                  className="mt-0.5"
                  onChange={(event) => setConsent(event.target.checked)}
                />
                我同意将待分析的聊天记录与必要历史背景发送给所选模型。
              </label>
              {(!unfinished || (unfinished.analysisProfile && !matchingReport)) &&
              coverage.pending >= minimum ? (
                <Button
                  variant="primary"
                  size="md"
                  disabled={busy || !consent || !selection}
                  onClick={() => void createAndRun('incremental')}
                  className="self-start"
                >
                  {busy ? '正在分析…' : '生成关系报告'}
                </Button>
              ) : null}
              <details className="self-start text-xs text-ink-muted">
                <summary className="cursor-pointer">其他分析操作</summary>
                <p className="mt-1">重新分析会发送该联系人或指定会话的完整历史，旧报告仍保留。</p>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy || !consent || !selection}
                  onClick={() => void createAndRun('full')}
                >
                  重新分析完整历史
                </Button>
              </details>
            </div>

            {runner.error ? <FailureNotice error={runner.error} /> : null}
          </div>
        )}
      </Dialog>

      <Dialog
        open={reportOpen}
        onClose={() => {
          setReportOpen(false)
          setEvidenceIds([])
        }}
        title="关系分析报告"
        size="lg"
      >
        {viewing ? (
          <CloudReportView
            ownerId={contact?.id}
            conversationId={session?.conversationId}
            content={viewing}
            identity={contactIdentity}
            focus={reportFocus}
            onViewEvidence={contact ? setEvidenceIds : undefined}
          />
        ) : null}
      </Dialog>
      <EvidenceDialog
        open={reportOpen && !!contact && evidenceIds.length > 0}
        ids={evidenceIds}
        contact={contact}
        conversationId={viewing?.scope?.conversationId}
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

/** 读取当前登录 token；未登录时返回空串，由界面提示登录。 */
function safeToken(): string {
  try {
    return requireToken()
  } catch {
    return ''
  }
}
