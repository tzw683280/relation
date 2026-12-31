import { useEffect, useMemo, useRef, useState } from 'react'

import { usePlatformStore } from '@/store/usePlatformStore'

import { requireToken } from '@/features/auth/store'
import { resolveFeatureProvider } from '@/features/analysis/provider'
import type { ResolvedAnalysisProvider } from '@/features/analysis/provider'
import { useAccountView } from '@/features/contacts/account-view'
import {
  listScanBatches,
  listScanTargets,
  estimateScan,
  updateScanBatch,
} from '@/features/todos/cloud'
import { runTodoScan, type RunScanResult, type ScanProgress } from '@/features/todos/scan'
import {
  scanBatchStatusLabels,
  type ScanBatch,
  type ScanCheckpoint,
  type ScanEstimate,
  type ScanRange,
  type ScanTarget,
} from '@/features/todos/types'
import { TaskControlBar } from '@/features/tasks/TaskControlBar'
import type { CloudContactOverview } from '@/features/import/cloud'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge, type BadgeTone } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/EmptyState'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { Progress } from '@/components/ui/Progress'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { Spinner } from '@/components/ui/Spinner'

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function formatDateTime(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

function describeRange(range: ScanRange): string {
  if (range.mode === 'all') return '全部已导入消息'
  return `${formatDateTime(range.start)} ~ ${formatDateTime(range.end)}`
}

const statusTone: Record<ScanBatch['status'], BadgeTone> = {
  running: 'accent',
  paused: 'warn',
  stopped: 'warn',
  completed: 'success',
  failed: 'danger',
  cancelled: 'warn',
}

export interface ScanPanelProps {
  contactId?: string
  /** 候选写入或扫描结束后刷新待确认列表。 */
  onCandidatesChanged: () => void
  onGoConfirm: () => void
  /** 按 contactId 精确索引的联系人；头像只取自该联系人自身数据。 */
  contacts?: ReadonlyMap<string, CloudContactOverview>
}

/**
 * 手动扫描：用户选择对象与时间范围、确认信息后才调用模型。
 * 页面加载、刷新、切换标签都不会触发扫描。
 */
export function ScanPanel({
  contactId,
  onCandidatesChanged,
  onGoConfirm,
  contacts,
}: ScanPanelProps) {
  const view = useAccountView()?.view
  const [targets, setTargets] = useState<ScanTarget[] | null>(null)
  const [history, setBatches] = useState<ScanBatch[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [rangeMode, setRangeMode] = useState<'all' | 'custom'>('all')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [provider, setProvider] = useState<ResolvedAnalysisProvider | null | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [estimate, setEstimate] = useState<ScanEstimate | null>(null)
  const [estimating, setEstimating] = useState(false)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<ScanProgress | null>(null)
  const [result, setResult] = useState<RunScanResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [activeBatch, setActiveBatch] = useState<ScanBatch | null>(null)
  const [activeCheckpoint, setActiveCheckpoint] = useState<ScanCheckpoint | null>(null)
  const [scanControl, setScanControl] = useState<'pausing' | 'stopping' | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const intentRef = useRef<'pause' | 'stop' | null>(null)

  const historyRequest = useRef(0)
  const [readingHistory, setReadingHistory] = useState(false)
  const [historyNote, setHistoryNote] = useState('')
  const refreshHistory = async (manual = false) => {
    const request = ++historyRequest.current
    setReadingHistory(true)
    setHistoryNote('')
    try {
      const items = await listScanBatches(requireToken(), 30, contactId, platform, view)
      if (request !== historyRequest.current) return
      if (manual)
        setHistoryNote(
          JSON.stringify(items) === JSON.stringify(history) ? '记录没有变化' : '扫描记录已更新',
        )
      setBatches(items)
    } catch (cause) {
      if (request === historyRequest.current)
        setHistoryNote(cause instanceof Error ? cause.message : '读取扫描记录失败，请重试')
    } finally {
      if (request === historyRequest.current) setReadingHistory(false)
    }
  }

  const platform = usePlatformStore((state) => state.platform)

  useEffect(() => {
    const initial = ++historyRequest.current
    let cancelled = false
    void (async () => {
      try {
        const token = requireToken()
        const [targetItems, batchItems, resolved] = await Promise.all([
          listScanTargets(token, platform, contactId, view),
          listScanBatches(token, 30, contactId, platform, view),
          resolveFeatureProvider('analysis').catch(() => null),
        ])
        if (cancelled) return
        const scoped = targetItems.filter((t) => !contactId || t.contactId === contactId)
        setTargets(scoped)
        if (contactId) setSelected(new Set(scoped.map((t) => t.conversationId)))
        if (initial === historyRequest.current) {
          setBatches(batchItems)
          setReadingHistory(false)
          setHistoryNote('')
        }
        setProvider(resolved)
      } catch (cause) {
        if (cancelled) return
        setLoadError(cause instanceof Error ? cause.message : '读取扫描对象失败')
        setTargets([])
        setProvider(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [platform, contactId, view])

  const batches = history.filter(
    (batch) =>
      batch.targets.length &&
      batch.targets.every((t) =>
        targets?.some(
          (item) => item.conversationId === t.conversationId && item.contactId === t.contactId,
        ),
      ),
  )
  const selectedTargets = useMemo(
    () => (targets ?? []).filter((target) => selected.has(target.conversationId)),
    [targets, selected],
  )
  const selectedMessageCount = selectedTargets.reduce((sum, target) => sum + target.messageCount, 0)

  const buildRange = (): ScanRange | null => {
    if (rangeMode === 'all') return { mode: 'all' }
    if (!start || !end) return null
    const startDate = new Date(start)
    const endDate = new Date(end)
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) return null
    if (startDate > endDate) return null
    return { mode: 'custom', start: startDate.toISOString(), end: endDate.toISOString() }
  }

  const toggleTarget = (conversationId: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(conversationId)) next.delete(conversationId)
      else next.add(conversationId)
      return next
    })
    setEstimate(null)
    setResult(null)
    setError(null)
  }

  const handleEstimate = async () => {
    setError(null)
    setResult(null)
    if (selectedTargets.length === 0) {
      setError('请先选择要扫描的群聊或联系人')
      return
    }
    const range = buildRange()
    if (!range) {
      setError('请选择有效的开始与结束时间')
      return
    }
    setEstimating(true)
    try {
      const token = requireToken()
      const data = await estimateScan(token, {
        targets: selectedTargets.map((target) => ({ conversationId: target.conversationId })),
        range,
      })
      setEstimate({
        ...data,
        history: data.history.filter((batch) =>
          batch.targets.every((t) => !contactId || t.contactId === contactId),
        ),
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '估算失败，请重试')
    } finally {
      setEstimating(false)
    }
  }

  async function executeScan(args: {
    targets: ScanTarget[]
    range: ScanRange
    provider: ResolvedAnalysisProvider
    batch?: ScanBatch
    checkpoint?: ScanCheckpoint | null
  }) {
    const controller = new AbortController()
    abortRef.current = controller
    intentRef.current = null
    setRunning(true)
    setScanControl(null)
    setError(null)
    setResult(null)
    setProgress(null)
    if (args.batch) {
      setActiveBatch(args.batch)
      setActiveCheckpoint(args.checkpoint ?? args.batch.checkpoint)
    } else {
      setActiveBatch(null)
      setActiveCheckpoint(null)
    }
    try {
      const outcome = await runTodoScan({
        provider: args.provider,
        targets: args.targets,
        range: args.range,
        signal: controller.signal,
        onProgress: setProgress,
        onBatch: setActiveBatch,
        batch: args.batch,
        checkpoint: args.checkpoint,
        intent: () => intentRef.current,
      })
      setResult(outcome)
      setActiveCheckpoint(outcome.checkpoint)
      if (!outcome.paused && !outcome.cancelled) {
        setActiveBatch(null)
        setActiveCheckpoint(null)
      }
      onCandidatesChanged()
      void refreshHistory()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '扫描失败，请重试'
      setError(message)
      // 失败/中断也可能已保存部分候选，立即刷新让用户确认。
      onCandidatesChanged()
      void refreshHistory()
    } finally {
      setRunning(false)
      setScanControl(null)
      abortRef.current = null
      intentRef.current = null
    }
  }

  const handleStart = async () => {
    if (!estimate || !provider) return
    const range = buildRange()
    if (!range) return
    await executeScan({ targets: selectedTargets, range, provider })
  }

  const handleResume = async () => {
    if (!activeBatch || !provider) return
    const batchTargets = activeBatch.targets.flatMap((t) =>
      (targets ?? []).filter(
        (item) =>
          item.conversationId === t.conversationId &&
          item.contactId === t.contactId &&
          item.kind === t.kind,
      ),
    )
    if (!batchTargets.length || batchTargets.length !== activeBatch.targets.length) {
      setError('原扫描对象已不可用，无法继续；请重新选择对象后开始新的扫描。')
      return
    }
    await executeScan({
      targets: batchTargets,
      range: activeBatch.range,
      provider,
      batch: activeBatch,
      checkpoint: activeCheckpoint ?? activeBatch.checkpoint,
    })
  }

  const handleResumeBatch = async (batch: ScanBatch) => {
    const batchTargets = batch.targets.flatMap((t) =>
      (targets ?? []).filter(
        (item) =>
          item.conversationId === t.conversationId &&
          item.contactId === t.contactId &&
          item.kind === t.kind,
      ),
    )
    if (!batchTargets.length || batchTargets.length !== batch.targets.length) {
      setError('原扫描对象已不可用，无法继续；请重新选择对象后开始新的扫描。')
      return
    }
    const resolved = provider ?? (await resolveFeatureProvider('analysis').catch(() => null))
    if (!resolved) {
      setError('当前没有可用模型，请先在模型管理中完成配置。')
      return
    }
    setSelected(new Set(batchTargets.map((t) => t.conversationId)))
    setEstimate(null)
    await executeScan({
      targets: batchTargets,
      range: batch.range,
      provider: resolved,
      batch,
      checkpoint: batch.checkpoint,
    })
  }

  const handlePause = () => {
    if (!running) return
    intentRef.current = 'pause'
    setScanControl('pausing')
    abortRef.current?.abort()
  }

  const handleStop = () => {
    if (running) {
      intentRef.current = 'stop'
      setScanControl('stopping')
      abortRef.current?.abort()
      return
    }
    if (!activeBatch) return
    const token = requireToken()
    setScanControl('stopping')
    void updateScanBatch(token, activeBatch.id, {
      status: 'stopped',
      candidateCount: activeBatch.candidateCount,
      checkpoint: activeCheckpoint ?? activeBatch.checkpoint,
    })
      .then((batch) => {
        setActiveBatch(batch)
        setActiveCheckpoint(batch.checkpoint)
        setResult((current) => (current ? { ...current, paused: false, cancelled: true } : current))
        void refreshHistory()
      })
      .catch((cause) => {
        setError(cause instanceof Error ? cause.message : '停止扫描失败，请重试')
      })
      .finally(() => setScanControl(null))
  }

  const overallTotal = estimate?.total ?? selectedMessageCount
  const overallProcessed = useMemo(() => {
    if (!progress || !estimate) return 0
    const before = estimate.items
      .slice(0, progress.targetIndex)
      .reduce((sum, item) => sum + item.messageCount, 0)
    return before + progress.processed
  }, [progress, estimate])

  return (
    <div className="flex flex-col gap-5">
      <Card className="p-4">
        <SectionHeading
          level={3}
          title="1. 选择扫描对象"
          actions={
            <span className="text-[12px] text-ink-muted">
              已选 {selectedTargets.length} 个对象 · 共 {selectedMessageCount} 条消息
            </span>
          }
        />

        {loadError ? <p className="mt-3 text-xs text-danger">{loadError}</p> : null}

        {targets === null ? (
          <div className="flex items-center gap-2 py-6 text-sm text-ink-muted">
            <Spinner /> 正在读取已导入的聊天记录…
          </div>
        ) : targets.length === 0 ? (
          <EmptyState
            className="mt-4"
            icon="upload"
            title="还没有可扫描的聊天记录"
            description="先导入聊天记录，再回来扫描。"
          />
        ) : (
          <div
            className="option-group mt-3 flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-1"
            data-slot="scroll"
          >
            <LiquidIndicator value={[...selected].join(',')} />
            {targets.map((target) => {
              const contact = target.contactId ? (contacts?.get(target.contactId) ?? null) : null
              return (
                <label
                  key={target.conversationId}
                  data-selected={selected.has(target.conversationId)}
                  className="option-card flex cursor-pointer items-start gap-3 px-3 py-2.5"
                >
                  <input
                    type="checkbox"
                    aria-label={target.name}
                    className="mt-0.5 size-4 shrink-0 accent-accent"
                    checked={selected.has(target.conversationId)}
                    onChange={() => toggleTarget(target.conversationId)}
                  />
                  {target.contactId ? (
                    <ContactAvatar
                      className="mt-0.5"
                      name={contact?.displayName ?? target.name}
                      avatarUrl={contact?.avatarUrl}
                      platform={contact?.source}
                      size="sm"
                      isGroup={target.kind === 'group'}
                      showPlatformBadge
                    />
                  ) : null}
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-medium text-ink">{target.name}</span>
                      <Badge tone={target.kind === 'group' ? 'accent' : 'neutral'}>
                        {target.kind === 'group' ? '群聊' : '联系人'}
                      </Badge>
                      <span className="text-[11px] text-ink-muted">
                        {target.messageCount} 条消息
                      </span>
                    </span>
                    <span className="text-[11px] text-ink-muted">
                      {target.lastAt
                        ? `最近消息：${formatDateTime(target.lastAt)}`
                        : '暂无消息时间'}
                      {target.selfAliases.length > 0
                        ? ` · 你的昵称：${target.selfAliases.join('、')}`
                        : ''}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>
        )}
      </Card>

      <Card className="p-4">
        <SectionHeading level={3} title="2. 选择时间范围" />
        <div
          className="segment-track mt-3 inline-flex max-w-full flex-wrap items-center gap-0.5 p-1"
          role="group"
          aria-label="选择时间范围"
        >
          <LiquidIndicator value={rangeMode} />
          <button
            type="button"
            aria-pressed={rangeMode === 'all'}
            onClick={() => {
              setRangeMode('all')
              setEstimate(null)
            }}
            className={`h-8 rounded-full px-3.5 text-[13px] font-medium ${
              rangeMode === 'all' ? 'text-accent-hover' : 'text-ink-muted hover:text-ink'
            }`}
          >
            全部已导入消息
          </button>
          <button
            type="button"
            aria-pressed={rangeMode === 'custom'}
            onClick={() => {
              setRangeMode('custom')
              setEstimate(null)
            }}
            className={`h-8 rounded-full px-3.5 text-[13px] font-medium ${
              rangeMode === 'custom' ? 'text-accent-hover' : 'text-ink-muted hover:text-ink'
            }`}
          >
            自定义起止日期
          </button>
        </div>
        {rangeMode === 'custom' ? (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-[13px] text-ink-soft">
              开始时间
              <input
                type="datetime-local"
                value={start}
                onChange={(event) => {
                  setStart(event.target.value)
                  setEstimate(null)
                }}
                className="field-inset h-10 rounded-md border border-line px-3 text-sm text-ink focus:border-accent focus:outline-none"
              />
            </label>
            <label className="flex flex-col gap-1.5 text-[13px] text-ink-soft">
              结束时间
              <input
                type="datetime-local"
                value={end}
                onChange={(event) => {
                  setEnd(event.target.value)
                  setEstimate(null)
                }}
                className="field-inset h-10 rounded-md border border-line px-3 text-sm text-ink focus:border-accent focus:outline-none"
              />
            </label>
          </div>
        ) : null}
      </Card>

      <Card className="p-4">
        <SectionHeading level={3} title="3. 确认扫描信息" />
        <div className="mt-3 flex flex-col gap-2 text-[13px] text-ink-soft">
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <span>
              扫描对象：
              {selectedTargets.length > 0
                ? selectedTargets.map((target) => target.name).join('、')
                : '尚未选择'}
            </span>
          </div>
          <div>时间范围：{describeRange(buildRange() ?? { mode: 'all' })}</div>
          <div>
            预计处理消息：
            {estimate
              ? `${estimate.total} 条`
              : selectedMessageCount > 0
                ? `约 ${selectedMessageCount} 条（点击估算确认）`
                : '尚未选择对象'}
          </div>
          <div>
            使用的 AI 模型：
            {provider === undefined
              ? '正在读取模型配置…'
              : provider
                ? `${provider.providerName} · ${provider.model}`
                : '未找到已配置的供应商，请先在「模型管理」完成接入'}
          </div>
        </div>

        {estimate ? (
          <div className="mt-3 flex flex-col gap-2 rounded-md border border-line bg-surface-muted/60 p-3 text-[12px] text-ink-muted">
            {estimate.items.map((item) => (
              <div key={item.conversationId} className="flex flex-wrap justify-between gap-2">
                <span>
                  {item.name}（{item.kind === 'group' ? '群聊' : '联系人'}）
                </span>
                <span>{item.messageCount} 条</span>
              </div>
            ))}
            {estimate.total === 0 ? (
              <p className="text-warn">所选时间范围内没有消息，无法扫描。</p>
            ) : null}
            {estimate.history.length > 0 ? (
              <p>此前已扫描过 {estimate.history.length} 次，重复内容自动去重。</p>
            ) : null}
          </div>
        ) : null}

        {error ? <p className="mt-3 text-xs text-danger">{error}</p> : null}

        {running ? (
          <div className="mt-4 flex flex-col gap-3">
            <Progress
              value={overallProcessed}
              max={Math.max(overallTotal, 1)}
              label={progress ? `正在扫描：${progress.targetName}` : '正在准备消息…'}
              description={`${overallProcessed} / ${overallTotal} 条`}
            />
            <TaskControlBar
              status={scanControl ?? 'running'}
              canPause
              onPause={handlePause}
              onStop={handleStop}
            />
          </div>
        ) : result?.paused || result?.cancelled ? (
          <div className="mt-4 flex flex-col gap-2">
            <TaskControlBar
              status={result.paused ? 'paused' : 'stopped'}
              onResume={() => void handleResume()}
              onStop={result.paused ? handleStop : undefined}
              resumeLabel="继续扫描"
            />
          </div>
        ) : (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void handleEstimate()}
              disabled={estimating || selectedTargets.length === 0}
            >
              {estimating ? '估算中…' : '估算消息数量'}
            </Button>
            <Button
              size="sm"
              onClick={() => void handleStart()}
              disabled={!estimate || !provider || estimate.total === 0}
            >
              开始扫描
            </Button>
          </div>
        )}

        {result ? (
          <div className="mt-4 rounded-md border border-line bg-surface-muted/60 px-3 py-2.5 text-[12px] text-ink-soft">
            {result.cancelled ? (
              <p>本次扫描已停止，已识别的候选已保存，可继续扫描。</p>
            ) : result.paused ? (
              <p>本次扫描已暂停，已识别的候选已保存，可继续扫描。</p>
            ) : (
              <p>
                扫描完成：新增候选 {result.inserted} 条
                {result.duplicates > 0 ? `，去重 ${result.duplicates} 条` : ''}
                {result.skipped > 0 ? `，跳过 ${result.skipped} 条无有效证据的事项` : ''}。
              </p>
            )}
            {result.inserted > 0 ? (
              <Button className="mt-2" size="sm" variant="secondary" onClick={onGoConfirm}>
                去待确认事项查看
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>

      <Card className="p-4">
        <div className="flex items-center justify-between gap-3">
          <SectionHeading level={3} title="扫描记录" />
          <span role="status" className="text-xs text-ink-muted">
            {historyNote}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={readingHistory}
            onClick={() => void refreshHistory(true)}
          >
            {readingHistory ? '刷新中…' : '刷新'}
          </Button>
        </div>
        {batches.length === 0 ? (
          <p className="mt-3 text-[12px] text-ink-muted">还没有扫描记录。</p>
        ) : (
          <div className="mt-3 flex flex-col gap-2">
            {batches.map((batch) => (
              <div
                key={batch.id}
                className="flex flex-col gap-1 rounded-md border border-line px-3 py-2.5 text-[12px]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={statusTone[batch.status]}>
                    {scanBatchStatusLabels[batch.status]}
                  </Badge>
                  <span className="text-ink-soft">
                    {batch.targets.map((target) => target.name).join('、') || '未知对象'}
                  </span>
                  <span className="text-ink-muted">{formatDateTime(batch.createdAt)}</span>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-ink-muted">
                  <span>范围：{describeRange(batch.range)}</span>
                  <span>候选：{batch.candidateCount} 条</span>
                  {batch.provider || batch.model ? (
                    <span>
                      模型：{batch.provider ?? '未知'}
                      {batch.model ? ` · ${batch.model}` : ''}
                    </span>
                  ) : null}
                </div>
                {batch.status === 'failed' && batch.error ? (
                  <p className="text-danger">失败原因：{batch.error}</p>
                ) : null}
                {batch.status === 'paused' ||
                batch.status === 'stopped' ||
                batch.status === 'failed' ? (
                  <div>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={running}
                      onClick={() => void handleResumeBatch(batch)}
                    >
                      继续扫描
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}
