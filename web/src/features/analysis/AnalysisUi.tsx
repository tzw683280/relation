import { useEffect, useState } from 'react'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { currentToken } from '@/features/auth/store'
import { apiRequest } from '@/lib/api-client'
import type { AnalysisFailureView, AnalysisRequestLog } from '@/features/analysis/cloud-analysis'
import type { EnginePhase } from '@/features/analysis/engine'
import type { AnalysisSession } from '@/features/analysis/sessions'
import type { ModelOption, ModelSelection } from '@/features/analysis/models'
import type { ProviderId } from '@/constants/providers'
import {
  thinkingLevelDescriptions,
  thinkingLevelLabels,
  thinkingLevels,
  thinkingSupportFor,
  type ThinkingLevel,
} from '@/features/analysis/model-params'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Icon } from '@/components/ui/Icon'
import { Select } from '@/components/ui/Input'

/**
 * 联系人身份：所有展示「具体联系人」的界面都从这里取头像与平台。
 * 平台严格隔离：头像地址只来自该联系人自身，调用方不得做同名或跨平台匹配。
 */
export interface ContactIdentity {
  name: string
  avatarUrl?: string | null
  /** 联系人来源平台（contacts.source，例如 wechat / qq / file）。 */
  platform?: string | null
  isGroup?: boolean
}

export function ModelSelect({
  options,
  selection,
  onChange,
  disabled,
  hint,
}: {
  options: ModelOption[]
  selection: ModelSelection | null
  onChange: (selection: ModelSelection) => void
  disabled?: boolean
  hint?: string
}) {
  if (options.length === 0) {
    return (
      <p className="rounded-md border border-warn/25 bg-warn-soft/60 px-3 py-2 text-[12px] text-warn">
        尚未配置可用的模型供应商，请先在「模型管理」中保存 API Key。
      </p>
    )
  }
  return (
    <Select
      label="模型"
      value={selection ? `${selection.providerId}::${selection.model}` : ''}
      disabled={disabled}
      onChange={(event) => {
        const option = options.find((item) => item.key === event.target.value)
        if (option) onChange({ providerId: option.providerId, model: option.model })
      }}
      hint={hint ?? '使用你在模型管理中保存的供应商与模型；API Key 只保存在本机。'}
    >
      {options.map((option) => (
        <option key={option.key} value={option.key}>
          {option.providerName} · {option.model}
          {option.isFree ? ' · 免费' : ''}
        </option>
      ))}
    </Select>
  )
}

/**
 * 低 / 中 / 高三档思考强度。
 * 不向普通用户展示 reasoning_effort、max_tokens 等技术参数；
 * 模型不支持可调档位时明确说明使用供应商默认策略，不伪造能力。
 */
export function ThinkingLevelSelect({
  providerId,
  model,
  level,
  onChange,
  disabled,
}: {
  providerId: ProviderId | null | undefined
  model: string | null | undefined
  level: ThinkingLevel
  onChange: (level: ThinkingLevel) => void
  disabled?: boolean
}) {
  const supported = providerId && model ? thinkingSupportFor(providerId, model) !== 'none' : false

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-medium text-ink-soft">思考强度</span>
        {supported ? (
          <span className="text-xs text-ink-muted">{thinkingLevelDescriptions[level]}</span>
        ) : null}
      </div>
      {!providerId || !model ? (
        <p className="text-[10px] leading-relaxed text-ink-muted">选择模型后可调整思考强度。</p>
      ) : supported ? (
        <div role="radiogroup" aria-label="思考强度" className="segment-track flex gap-0.5 p-1">
          <LiquidIndicator value={level} />
          {thinkingLevels.map((item) => (
            <button
              key={item}
              type="button"
              role="radio"
              aria-checked={level === item}
              aria-label={`思考强度${thinkingLevelLabels[item]}`}
              title={thinkingLevelDescriptions[item]}
              disabled={disabled}
              onClick={() => onChange(item)}
              className={`rounded-full px-4 py-1 text-[13px] transition-colors disabled:opacity-50 ${
                level === item ? 'text-accent-hover font-medium' : 'text-ink-soft'
              }`}
            >
              {thinkingLevelLabels[item]}
            </button>
          ))}
        </div>
      ) : (
        <p className="text-[10px] leading-relaxed text-ink-muted">
          当前模型不支持调整思考强度，将使用供应商默认策略；分析范围与证据要求不受影响。
        </p>
      )}
    </div>
  )
}

function phaseLabel(phase: EnginePhase | null, session: AnalysisSession): string {
  if (phase?.kind === 'loading') return '正在读取聊天记录'
  if (phase?.kind === 'reading') {
    const continuing = phase.processedMessages > 0
    return `${continuing ? '正在继续阅读' : '正在分析聊天记录'}（第 ${phase.done + 1}/${phase.total} 部分）`
  }
  if (phase?.kind === 'report') {
    if (phase.step !== 'merge') return '正在综合生成报告'
    return phase.total && phase.done !== undefined
      ? `正在整理分段记忆（第 ${phase.done + 1}/${phase.total} 组）`
      : '正在整理分段记忆'
  }
  if (phase?.kind === 'saving') return '正在保存报告'
  if (session.status === 'completed') return '分析完成'
  if (session.status === 'failed') return '上次分析失败，进度已保存'
  if (session.status === 'synthesizing') return '上次综合生成请求已中断，未收到模型结果'
  if (session.status === 'saving') return '报告已生成，但保存尚未完成'
  if (session.status === 'paused') return '任务已暂停，进度已保存'
  if (session.status === 'stopped') return '任务已停止，进度已保存'
  if (session.cursor >= session.messageTotal && session.messageTotal > 0) {
    return session.memory.some((entry) => entry.skipped)
      ? '分段处理完成，部分片段无法判断'
      : '聊天记录已全部阅读'
  }
  if (session.cursor > 0) return '上次阅读位置已保存'
  return '准备开始'
}

/**
 * Token 统计：只展示供应商真实返回的字段。
 * 缓存命中率 = 缓存命中输入 / 全部输入；未返回缓存字段的供应商不显示该指标。
 */
export function TokenSummary({ requests }: { requests: AnalysisRequestLog[] }) {
  const missing = requests.filter((r) => r.usageKnown === false).length
  const promptTokens = requests.reduce((sum, item) => sum + item.promptTokens, 0)
  const completionTokens = requests.reduce((sum, item) => sum + item.completionTokens, 0)
  const hasCached = requests.some((item) => typeof item.cachedTokens === 'number')
  const cachedTokens = hasCached
    ? requests.reduce((sum, item) => sum + (item.cachedTokens ?? 0), 0)
    : null
  const hasReasoning = requests.some((item) => typeof item.reasoningTokens === 'number')
  const reasoningTokens = hasReasoning
    ? requests.reduce((sum, item) => sum + (item.reasoningTokens ?? 0), 0)
    : null
  const hitRate =
    cachedTokens !== null && promptTokens > 0
      ? Math.round((cachedTokens / promptTokens) * 100)
      : null

  return (
    <p className="text-[10px] leading-relaxed text-ink-muted">
      近期记录 {requests.length} 次 ·{' '}
      {missing === requests.length
        ? '用量未知'
        : `已记录输入 ${promptTokens} / 输出 ${completionTokens} tokens`}
      {missing ? ` · ${missing} 次回执不全` : ''}
      {reasoningTokens !== null ? ` · 思考 ${reasoningTokens}` : ''}
      {cachedTokens !== null
        ? ` · 缓存命中 ${cachedTokens}${hitRate !== null ? `（${hitRate}%）` : ''}`
        : ''}
      （以供应商账单为准）
    </p>
  )
}

type MeterRow = {
  provider: string
  model: string
  stage: string
  status: string
  requests: string
  reused: string
  input: string | null
  output: string | null
  reasoning: string | null
  cached: string | null
  written: string | null
  missing_usage: string
  amount: string | null
  currency: string | null
}
function SessionMeter({
  id,
  running,
  status,
  requests,
}: {
  id: string
  running: boolean
  status: string
  requests: AnalysisRequestLog[]
}) {
  const [meter, setMeter] = useState<{ id: string; status: string; rows: MeterRow[] } | null>(null)
  const rows = meter?.id === id && meter.status === status ? meter.rows : []
  useEffect(() => {
    let active = true
    const token = currentToken()
    if (running || !token) return
    void apiRequest<{ items: MeterRow[] }>(
      `/api/v1/analysis/sessions/calls/usage?sessionId=${id}`,
      { token },
    )
      .then(({ items }) => {
        if (active) setMeter({ id, status, rows: items })
      })
      .catch(() => {
        if (active) setMeter(null)
      })
    return () => {
      active = false
    }
  }, [id, running, status])
  if (running || !rows.length) return requests.length ? <TokenSummary requests={requests} /> : null
  const total = (field: 'requests' | 'reused' | 'missing_usage') =>
    rows.reduce((n, row) => n + Number(row[field]), 0)
  const labels: Record<string, string> = {
    read: '分段',
    merge: '合并',
    report: '报告',
    success: '成功',
    invalid: '格式异常',
    timeout: '超时',
    unknown: '未知',
    aborted: '已中断',
    pending: '尚无回执',
    reused: '本机复用',
    rejected: '请求被拒绝',
  }
  return (
    <details className="text-xs leading-relaxed text-ink-muted">
      <summary className="cursor-pointer">
        模型请求 {total('requests')} 次 · 本机复用 {total('reused')} 次 · 用量不全{' '}
        {total('missing_usage')} 次
      </summary>
      {rows.map((r, i) => (
        <p key={i}>
          {r.provider} / {r.model} · {labels[r.stage] ?? r.stage} · {labels[r.status] ?? r.status}
          {r.status === 'reused'
            ? ` ${r.reused} 次`
            : ` ${r.requests} 次 · 已知输入 ${r.input ?? '未知'} / 输出 ${r.output ?? '未知'} · 推理 ${r.reasoning ?? '未知'} · 缓存读取 ${r.cached ?? '未知'} / 写入 ${r.written ?? '未知'} · 费用 ${r.amount ? r.amount + ' ' + r.currency : '未知'}`}
        </p>
      ))}
      <p>按供应商回执汇总。缺失用量未计入，实际扣费以账单为准。</p>
    </details>
  )
}

/** 统一的会话进度卡片：真实条数、真实阶段，不显示虚假百分比。 */
export function SessionStatusCard({
  session,
  phase,
  running,
  error,
  control,
  canPause = true,
  canStop = true,
  onPause,
  onStop,
  onContinue,
  onGenerate,
  onViewReport,
  onResumeSave,
  canGenerate = true,
  contact,
}: {
  session: AnalysisSession
  phase: EnginePhase | null
  running: boolean
  error: AnalysisFailureView | null
  control?: 'pausing' | 'stopping' | null
  /** 当前阶段是否允许中途暂停；单次模型请求为 false。 */
  canPause?: boolean
  canStop?: boolean
  onPause?: () => void
  onStop: () => void
  onContinue: () => void
  onGenerate: () => void
  onViewReport?: () => void
  /** 报告草稿已存在时，仅重试保存，不调用模型。 */
  onResumeSave?: () => void
  canGenerate?: boolean
  /** 分析对象身份；传入时在进度卡片上显示对应联系人头像。 */
  contact?: ContactIdentity | null
}) {
  const total = Math.max(session.messageTotal, session.cursor, 1)
  const processed =
    session.memory.length || session.status === 'completed' || session.status === 'saving'
      ? session.cursor
      : 0
  const percent = Math.min(100, Math.round((processed / total) * 100))
  const finishedReading = session.messageTotal > 0 && session.cursor >= session.messageTotal
  const completed = session.status === 'completed'
  const saving = session.status === 'saving'
  const interrupted =
    !completed &&
    !running &&
    (session.status === 'synthesizing' ||
      session.status === 'saving' ||
      session.status === 'paused' ||
      session.status === 'stopped')

  return (
    <div className="flex flex-col gap-3 rounded-md border border-accent/20 bg-accent-soft/40 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {contact ? (
            <ContactAvatar
              name={contact.name}
              avatarUrl={contact.avatarUrl ?? null}
              platform={contact.platform ?? null}
              size="sm"
              showPlatformBadge
              isGroup={contact.isGroup}
            />
          ) : null}
          <p className="text-[12px] font-medium text-accent">{phaseLabel(phase, session)}</p>
        </div>
        {session.model ? (
          <span className="text-[10px] text-ink-muted">
            {session.provider ?? ''} · {session.model}
          </span>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
        <div className="rounded border border-line bg-surface/70 px-2 py-1.5">
          <p className="text-[10px] text-ink-muted">消息总数</p>
          <p className="text-ink tabular-nums">{session.messageTotal}</p>
        </div>
        <div className="rounded border border-line bg-surface/70 px-2 py-1.5">
          <p className="text-[10px] text-ink-muted">已阅读</p>
          <p className="text-ink tabular-nums">{processed}</p>
        </div>
        <div className="rounded border border-line bg-surface/70 px-2 py-1.5">
          <p className="text-[10px] text-ink-muted">剩余</p>
          <p className="text-ink tabular-nums">{Math.max(session.messageTotal - processed, 0)}</p>
        </div>
        <div className="rounded border border-line bg-surface/70 px-2 py-1.5">
          <p className="text-[10px] text-ink-muted">已阅读比例</p>
          <p className="text-ink tabular-nums">{percent}%</p>
        </div>
      </div>

      <div className="progress-track h-1.5 w-full overflow-hidden rounded-full bg-line">
        <div
          className="h-full rounded-full bg-accent transition-all"
          style={{ width: `${percent}%` }}
        />
      </div>

      <SessionMeter
        key={session.id}
        id={session.id}
        running={running}
        status={session.status}
        requests={session.requests}
      />

      {saving && !running ? (
        <p className="text-[10px] leading-relaxed text-warn">
          报告内容已经生成并保存为草稿；重试保存不会再次调用模型，也不会产生新的 token 费用。
        </p>
      ) : null}
      {interrupted && !saving && !running ? (
        <p className="text-[10px] leading-relaxed text-warn">
          {session.status === 'paused'
            ? '任务已暂停。已完成的阅读批次已经保存，继续时不会重复发送或重复计费这些批次。'
            : session.status === 'stopped'
              ? '任务已停止。已完成的阅读批次仍然保留，继续时从上次成功位置恢复；未完成的当前批次会重做。'
              : '上次综合请求没有返回结果（可能因刷新或关闭页面而中断），未产生报告。重新生成会再次调用模型并产生新的 token 费用；已完成的阅读进度会复用，不会重复发送聊天记录。'}
        </p>
      ) : null}
      {running && phase?.kind === 'report' ? (
        <p className="text-[10px] leading-relaxed text-ink-muted">
          单次综合请求最长等待约 5 分钟。可切换页面，在任务中心查看进度。
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {running ? (
          <>
            {canPause && onPause ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={onPause}
                disabled={control !== null && control !== undefined}
              >
                {control === 'pausing' ? '正在暂停…' : '暂停'}
              </Button>
            ) : null}
            {canStop && (
              <Button size="sm" variant="danger" onClick={onStop} disabled={control === 'stopping'}>
                {control === 'stopping' ? '正在停止…' : '停止'}
              </Button>
            )}
          </>
        ) : null}
        {!running && saving && onResumeSave ? (
          <Button size="sm" variant="primary" onClick={onResumeSave}>
            继续保存报告（不调用模型）
          </Button>
        ) : null}
        {!running && !completed && !finishedReading ? (
          <Button size="sm" variant="primary" onClick={onContinue}>
            {session.cursor > 0 ? '继续阅读' : '开始阅读'}
          </Button>
        ) : null}
        {!running && session.status === 'paused' ? (
          <Button size="sm" variant="danger" onClick={onStop} disabled={control === 'stopping'}>
            {control === 'stopping' ? '正在停止…' : '停止'}
          </Button>
        ) : null}
        {!running && !completed && finishedReading && canGenerate && (!saving || !onResumeSave) ? (
          <Button size="sm" variant="primary" onClick={onGenerate}>
            {interrupted ? '重新生成报告（会再次调用模型）' : '生成关系分析'}
          </Button>
        ) : null}
        {!running && completed && onViewReport ? (
          <Button size="sm" variant="secondary" onClick={onViewReport}>
            查看报告
          </Button>
        ) : null}
        {completed ? (
          <Badge tone="success" dot>
            已保存
          </Badge>
        ) : null}
      </div>

      {running && canStop ? (
        <p className="text-[10px] leading-relaxed text-ink-muted">
          {canPause
            ? '暂停会在当前阅读批次结束后生效，已完成的批次继续保留；停止会立即取消当前请求，并保留已有结果。'
            : '当前是单次模型请求，无法中途暂停；停止会立即取消当前请求。未返回完整结果的请求不会计为有效结果，继续时会重做当前阶段。'}
        </p>
      ) : null}

      {error ? <FailureNotice error={error} /> : null}
    </div>
  )
}

export function FailureNotice({ error }: { error: AnalysisFailureView }) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-md border border-danger/25 bg-danger-soft/60 p-3 text-[12px]"
    >
      <p className="flex items-center gap-1.5 font-medium text-danger">
        <Icon name="alert" size={14} />
        {error.stage}失败：{error.title}
      </p>
      <p className="leading-relaxed text-danger/90">{error.detail}</p>
      <p className="text-[11px] text-ink-muted">
        {error.recoverable
          ? '已完成的部分已经保存，再次点击会从上次成功的位置继续，不会重复发送已阅读的内容。'
          : '该错误无法通过重试解决，请根据上面的原因调整后重新开始。'}
      </p>
      {error.diagnostics ? (
        <details className="rounded border border-line bg-surface/70 p-2 text-[11px] text-ink-muted">
          <summary className="cursor-pointer select-none">查看供应商返回的原始诊断</summary>
          <dl className="mt-2 grid grid-cols-1 gap-1 sm:grid-cols-2">
            <div className="flex gap-1">
              <dt className="text-ink-muted">HTTP 状态：</dt>
              <dd className="text-ink-soft">{error.diagnostics.status || '无响应'}</dd>
            </div>
            <div className="flex gap-1">
              <dt className="text-ink-muted">结束原因：</dt>
              <dd className="text-ink-soft">{error.diagnostics.finishReason ?? '未提供'}</dd>
            </div>
            <div className="flex gap-1">
              <dt className="text-ink-muted">temperature：</dt>
              <dd className="text-ink-soft">
                {error.diagnostics.temperature === null ||
                error.diagnostics.temperature === undefined
                  ? '未发送'
                  : error.diagnostics.temperature}
              </dd>
            </div>
            <div className="flex gap-1">
              <dt className="text-ink-muted">正文长度：</dt>
              <dd className="text-ink-soft">{error.diagnostics.contentChars} 字符</dd>
            </div>
            <div className="flex gap-1">
              <dt className="text-ink-muted">Token：</dt>
              <dd className="text-ink-soft">
                {error.diagnostics.usage
                  ? `输入 ${error.diagnostics.usage.promptTokens} / 输出 ${error.diagnostics.usage.completionTokens}`
                  : '未提供'}
              </dd>
            </div>
            <div className="flex gap-1">
              <dt className="text-ink-muted">思考 Token：</dt>
              <dd className="text-ink-soft">
                {error.diagnostics.reasoningTokens === null ||
                error.diagnostics.reasoningTokens === undefined
                  ? '未提供'
                  : error.diagnostics.reasoningTokens}
              </dd>
            </div>
          </dl>
          {error.diagnostics.providerMessage ? (
            <p className="mt-2 break-words text-ink-soft">
              供应商说明：{error.diagnostics.providerMessage}
            </p>
          ) : null}
        </details>
      ) : null}
    </div>
  )
}
