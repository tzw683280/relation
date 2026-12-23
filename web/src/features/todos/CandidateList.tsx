import { useMemo, useState } from 'react'

import { requireToken } from '@/features/auth/store'
import { acceptCandidates, ignoreCandidate } from '@/features/todos/cloud'
import { taskKindLabels, type ScanCandidate } from '@/features/todos/types'
import type { CloudContactOverview } from '@/features/import/cloud'
import { ContactAvatar } from '@/components/common/ContactAvatar'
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

export interface CandidateListProps {
  candidates: ScanCandidate[]
  onChanged: () => void
  onOpenEvidence: (
    ids: string[],
    title?: string,
    contactId?: string | null,
    conversationId?: string | null,
  ) => void
  /** 按 contactId 精确索引的联系人；头像只取自该联系人自身数据。 */
  contacts?: ReadonlyMap<string, CloudContactOverview>
}

/**
 * 待确认事项：AI 识别结果不会自动成为正式待办，
 * 必须由用户勾选（可先修改内容）后点击「添加到待办」。
 */
export function CandidateList({
  candidates,
  onChanged,
  onOpenEvidence,
  contacts,
}: CandidateListProps) {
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
    if (selectedCandidates.length > 500) {
      setError('一次最多确认 500 项，请分批选择。')
      return
    }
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
      const existing = result.accepted.filter((item) => item.existing).length
      setNotice(`新增 ${result.accepted.length - existing} 项，已存在 ${existing} 项${skippedText}`)
      const remaining = new Set(result.skipped.map((item) => item.candidateId))
      setSelected(remaining)
      setOverrides((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([id]) => remaining.has(id))),
      )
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
        description="识别结果不会自动保存，勾选后点击「添加到待办」才会正式保存。"
      />
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="surface-plain flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-ink-soft">
            <input
              type="checkbox"
              className="size-4 accent-accent"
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
          {busy
            ? '处理中…'
            : `添加到待办${selectedCandidates.length > 0 ? `（${selectedCandidates.length}）` : ''}`}
        </Button>
      </div>

      {error ? <p className="text-xs text-danger">{error}</p> : null}
      {notice ? <p className="text-xs text-success">{notice}</p> : null}

      {candidates.map((candidate) => {
        const evidenceCount = candidate.evidenceMessageIds.length
        const contact = candidate.contactId ? (contacts?.get(candidate.contactId) ?? null) : null
        const sourceName = contact?.displayName ?? candidate.sourceName ?? '未知来源'
        return (
          <Card key={candidate.id} className="p-4">
            <div className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 size-4 shrink-0 accent-accent"
                checked={selected.has(candidate.id)}
                onChange={() => toggle(candidate.id)}
                aria-label={`选择待确认事项：${candidate.title}`}
              />
              {candidate.contactId ? (
                <ContactAvatar
                  className="mt-0.5"
                  name={sourceName}
                  avatarUrl={contact?.avatarUrl}
                  platform={contact?.source}
                  size="md"
                  isGroup={candidate.sourceKind === 'group'}
                  showPlatformBadge
                />
              ) : null}
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[15px] font-medium text-ink">{candidate.title}</h3>
                  {candidate.taskKind === 'inferred' ? (
                    <Badge tone="gold">{taskKindLabels.inferred}</Badge>
                  ) : null}
                </div>

                <p className="text-[13px] text-ink-soft whitespace-pre-wrap">
                  {candidate.description}
                </p>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-muted">
                  <span>
                    {sourceName}
                    {candidate.sourceKind === 'group' ? '（群聊）' : '（联系人）'}
                  </span>
                  {candidate.dueAt ? (
                    <span>截止：{formatDateTime(candidate.dueAt)}</span>
                  ) : candidate.dueHint ? (
                    <span>聊天中未给出确定日期（{candidate.dueHint}）</span>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {evidenceCount > 0 ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        onOpenEvidence(
                          candidate.evidenceMessageIds,
                          candidate.title,
                          candidate.contactId,
                          candidate.conversationId,
                        )
                      }
                      leadingIcon="chat"
                    >
                      查看原文（{evidenceCount}）
                    </Button>
                  ) : null}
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
