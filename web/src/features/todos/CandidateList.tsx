import { useMemo, useState } from 'react'

import { requireToken } from '@/features/auth/store'
import { acceptCandidates, ignoreCandidate } from '@/features/todos/cloud'
import {
  attributionLabels,
  confidenceLabels,
  taskKindLabels,
  todoCategoryLabels,
  type ScanCandidate,
} from '@/features/todos/types'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/EmptyState'
import { TodoFormDialog, type TodoFormValue } from '@/features/todos/TodoDialogs'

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

const kindTone = {
  explicit: 'accent',
  promise: 'success',
  reply: 'neutral',
  followup: 'neutral',
  inferred: 'gold',
} as const

export interface CandidateListProps {
  candidates: ScanCandidate[]
  onChanged: () => void
  onOpenEvidence: (ids: string[], title?: string) => void
}

/**
 * 待确认事项：AI 识别结果不会自动成为正式待办，
 * 必须由用户勾选（可先修改内容）后点击「添加到待办」。
 */
export function CandidateList({ candidates, onChanged, onOpenEvidence }: CandidateListProps) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [overrides, setOverrides] = useState<Record<string, TodoFormValue>>({})
  const [editing, setEditing] = useState<ScanCandidate | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const selectedCandidates = useMemo(
    () => candidates.filter((candidate) => selected.has(candidate.id)),
    [candidates, selected],
  )
  const allSelected = candidates.length > 0 && selected.size === candidates.length

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(candidates.map((candidate) => candidate.id)))
  }

  const handleIgnore = async (candidate: ScanCandidate) => {
    setBusy(true)
    setError(null)
    try {
      await ignoreCandidate(requireToken(), candidate.id)
      setSelected((current) => {
        const next = new Set(current)
        next.delete(candidate.id)
        return next
      })
      setOverrides((current) => {
        const next = { ...current }
        delete next[candidate.id]
        return next
      })
      onChanged()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '忽略失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  const handleAccept = async () => {
    if (selectedCandidates.length === 0) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const items = selectedCandidates.map((candidate) => {
        const override = overrides[candidate.id]
        if (!override) return { candidateId: candidate.id }
        return {
          candidateId: candidate.id,
          title: override.title,
          description: override.description,
          dueAt: override.dueAt,
          category: override.category,
          note: override.note,
        }
      })
      const result = await acceptCandidates(requireToken(), items)
      const skippedText =
        result.skipped.length > 0
          ? `，跳过 ${result.skipped.length} 项（${result.skipped[0]?.reason ?? '证据校验未通过'}）`
          : ''
      setNotice(`已添加到待办 ${result.accepted.length} 项${skippedText}`)
      setSelected(new Set())
      setOverrides({})
      onChanged()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '添加到待办失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  if (candidates.length === 0) {
    return (
      <EmptyState
        icon="spark"
        title="暂无待确认事项"
        description="AI 识别的事项先进入这里，勾选确认后成为正式待办。"
      />
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <Card tone="muted" className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-ink-soft">
            <input
              type="checkbox"
              className="size-4"
              checked={allSelected}
              onChange={toggleAll}
              aria-label="全选待确认事项"
            />
            全选
          </label>
          <span className="text-[13px] text-ink-muted">
            已选 {selectedCandidates.length} / {candidates.length}
          </span>
        </div>
        <Button
          size="sm"
          onClick={() => void handleAccept()}
          disabled={busy || selectedCandidates.length === 0}
        >
          {busy ? '处理中…' : `添加到待办${selectedCandidates.length > 0 ? `（${selectedCandidates.length}）` : ''}`}
        </Button>
      </Card>

      {error ? <p className="text-xs text-danger">{error}</p> : null}
      {notice ? <p className="text-xs text-success">{notice}</p> : null}

      {candidates.map((candidate) => {
        const evidenceCount = candidate.evidenceMessageIds.length
        return (
          <Card key={candidate.id} className="p-4">
            <div className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 size-4 shrink-0"
                checked={selected.has(candidate.id)}
                onChange={() => toggle(candidate.id)}
                aria-label={`选择待确认事项：${candidate.title}`}
              />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[15px] font-medium text-ink">{candidate.title}</h3>
                  <Badge tone={kindTone[candidate.taskKind]}>
                    {taskKindLabels[candidate.taskKind]}
                  </Badge>
                  <Badge tone="outline">{todoCategoryLabels[candidate.category]}</Badge>
                  <Badge
                    tone={candidate.attribution === 'uncertain' ? 'warn' : 'neutral'}
                    dot={candidate.attribution === 'uncertain'}
                  >
                    {attributionLabels[candidate.attribution]}
                  </Badge>
                  {candidate.confidence ? (
                    <span className="text-[11px] text-ink-muted">
                      {confidenceLabels[candidate.confidence]}
                    </span>
                  ) : null}
                </div>

                <p className="text-[13px] text-ink-soft whitespace-pre-wrap">{candidate.description}</p>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-muted">
                  <span>
                    来源：{candidate.sourceName ?? '未知'}
                    {candidate.sourceKind === 'group' ? '（群聊）' : '（联系人）'}
                  </span>
                  {candidate.proposer ? <span>提出者：{candidate.proposer}</span> : null}
                  <span>
                    截止：
                    {candidate.dueAt
                      ? formatDateTime(candidate.dueAt)
                      : candidate.dueHint
                        ? `聊天中未给出确定日期（${candidate.dueHint}）`
                        : '未识别到'}
                  </span>
                </div>

                {candidate.attributionReason ? (
                  <p className="rounded-md bg-surface-muted/70 px-3 py-2 text-[12px] text-ink-muted">
                    判断依据：{candidate.attributionReason}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={evidenceCount === 0}
                    onClick={() => onOpenEvidence(candidate.evidenceMessageIds, candidate.title)}
                    leadingIcon="chat"
                  >
                    {evidenceCount > 0 ? `查看原文（${evidenceCount}）` : '无聊天证据'}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(candidate)}>
                    修改内容
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleIgnore(candidate)}
                    disabled={busy}
                  >
                    忽略
                  </Button>
                  {overrides[candidate.id] ? (
                    <Badge tone="accent">已修改，添加时使用修改后的内容</Badge>
                  ) : null}
                </div>
              </div>
            </div>
          </Card>
        )
      })}

      <TodoFormDialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title="修改候选事项"
        submitLabel="保存修改"
        initial={
          editing
            ? (overrides[editing.id] ?? {
                title: editing.title,
                description: editing.description,
                dueAt: editing.dueAt,
                category: editing.category,
                note: null,
              })
            : null
        }
        onSubmit={(value) => {
          if (!editing) return
          setOverrides((current) => ({ ...current, [editing.id]: value }))
          setEditing(null)
        }}
      />
    </div>
  )
}
