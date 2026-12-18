import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select, Textarea } from '@/components/ui/Input'
import {
  categories,
  certainties,
  operations,
  type AdvisorAction,
  type AdvisorWorkspace,
  type EditableCertainty,
  type MemoryCategory,
  type MemoryEntry,
} from './workspace'

type Edit = { id?: string; category: MemoryCategory; certainty: EditableCertainty; text: string }
const editable = (entry: MemoryEntry): EditableCertainty =>
  entry.certainty === 'user_fact' || entry.certainty === 'user_feeling'
    ? entry.certainty
    : 'inference'

export function AdvisorMemoryDialog({
  open,
  onClose,
  entries,
  report,
  summary,
  digest,
  busy,
  error,
  onChange,
  onReport,
}: {
  open: boolean
  onClose: () => void
  entries: MemoryEntry[]
  summary: string[]
  digest: string
  report: AdvisorWorkspace['report']
  busy: boolean
  error: string
  onChange: (action: AdvisorAction) => Promise<boolean>
  onReport: () => void
}) {
  const [edit, setEdit] = useState<Edit | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  function close() {
    setEdit(null)
    setDeleting(null)
    onClose()
  }
  const historical = entries.filter(
    (item) => item.status === 'changed' || item.status === 'refuted',
  )
  const active = entries.filter((item) => item.status !== 'changed' && item.status !== 'refuted')
  return (
    <Dialog open={open} onClose={close} title="顾问记忆" size="lg">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
          <p className="text-sm">当前报告 · {report?.title ?? '尚未关联'}</p>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              close()
              onReport()
            }}
          >
            {report ? '融合报告' : '关联报告'}
          </Button>
        </div>
        {report?.brief ? (
          <details className="rounded-md bg-surface-muted px-3 py-2 text-sm">
            <summary className="cursor-pointer">查看当前报告摘要</summary>
            <p className="mt-2 whitespace-pre-wrap text-ink-soft">{report.brief}</p>
          </details>
        ) : null}
        {summary.length || digest ? (
          <details className="rounded-md bg-surface-muted px-3 py-2 text-sm">
            <summary className="cursor-pointer">长期记忆摘要 · 跨对话共享</summary>
            {digest ? (
              <p className="mt-2 whitespace-pre-wrap break-words text-ink-soft">
                AI 整理 · {digest}
              </p>
            ) : null}
            <ul className="mt-2 space-y-2">
              {active
                .filter((entry) => summary.includes(entry.id))
                .map((entry) => (
                  <li key={entry.id} className="break-words">
                    <span className="mr-2 text-ink-muted">
                      {categories[entry.category]} ·{' '}
                      {entry.status === 'conflict' ? '存在分歧' : certainties[entry.certainty]}
                    </span>
                    {entry.text}
                  </li>
                ))}
            </ul>
          </details>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
        {deleting ? (
          <div
            className="space-y-2 rounded-md border border-line p-3"
            role="group"
            aria-label="确认删除记忆"
          >
            <p className="text-sm">
              {deleting === 'all'
                ? '清空该联系人的顾问记忆和摘要？历史对话和关联报告仍保留。继续咨询前需要重新融合报告。'
                : '删除这条记忆并重置从旧对话生成的摘要？'}
            </p>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setDeleting(null)}>
              取消
            </Button>{' '}
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() =>
                void onChange(
                  deleting === 'all' ? { kind: 'clear' } : { kind: 'delete', id: deleting },
                ).then((saved) => {
                  if (saved) setDeleting(null)
                })
              }
            >
              {deleting === 'all' ? '确认清空' : '确认删除'}
            </Button>
          </div>
        ) : null}
        {edit ? (
          <form
            className="space-y-2 rounded-md border border-line p-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (edit.text.trim())
                void onChange({ kind: 'memory', ...edit }).then((saved) => {
                  if (saved) setEdit(null)
                })
            }}
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <Select
                label="记忆类别"
                value={edit.category}
                disabled={busy}
                onChange={(event) =>
                  setEdit({ ...edit, category: event.target.value as MemoryCategory })
                }
              >
                {Object.entries(categories).map(([key, label]) => (
                  <option key={key} value={key} disabled={key === 'background' && !report}>
                    {label}
                  </option>
                ))}
              </Select>
              <Select
                label="表述依据"
                value={edit.certainty}
                disabled={busy}
                onChange={(event) =>
                  setEdit({ ...edit, certainty: event.target.value as EditableCertainty })
                }
              >
                <option value="inference">推断或待核实</option>
                <option value="user_fact">我确认的事实</option>
                <option value="user_feeling">我的感受</option>
              </Select>
            </div>
            <Textarea
              label="记忆内容"
              rows={3}
              maxLength={600}
              disabled={busy}
              value={edit.text}
              onChange={(event) => setEdit({ ...edit, text: event.target.value })}
            />
            <Button type="submit" size="sm" variant="primary" disabled={busy || !edit.text.trim()}>
              保存记忆
            </Button>{' '}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEdit(null)}>
              取消编辑
            </Button>
          </form>
        ) : null}
        {(Object.keys(categories) as MemoryCategory[]).map((category) => {
          const items = active.filter((entry) => entry.category === category).reverse()
          if (!items.length) return null
          return (
            <section key={category} className="space-y-1">
              <h3 className="text-sm font-semibold">{categories[category]}</h3>
              {items.length ? (
                <ul className="divide-y divide-line">
                  {items.map((entry) => (
                    <li key={entry.id} className="flex flex-wrap items-start gap-2 py-2">
                      <div className="min-w-48 flex-1">
                        <p className="text-xs text-ink-muted">
                          {[
                            certainties[entry.certainty],
                            entry.status === 'conflict'
                              ? '存在分歧'
                              : entry.operation === 'refuted'
                                ? '修正旧判断'
                                : entry.operation && operations[entry.operation],
                            entry.reportTitle,
                            new Date(entry.updatedAt ?? entry.at).toLocaleDateString(),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                        <p className="whitespace-pre-wrap break-words text-sm">{entry.text}</p>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          setDeleting(null)
                          setEdit({
                            id: entry.id,
                            category,
                            certainty: editable(entry),
                            text: entry.text,
                          })
                        }}
                      >
                        编辑
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          setEdit(null)
                          setDeleting(entry.id)
                        }}
                      >
                        删除
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-ink-muted">暂无{categories[category]}记忆。</p>
              )}
            </section>
          )
        })}
        {!active.length ? (
          <p className="text-sm text-ink-muted">暂无有效记忆。可以手动添加，或选择报告建立记忆。</p>
        ) : null}
        {historical.length ? (
          <details className="text-sm">
            <summary className="cursor-pointer">
              历史变化（{historical.length}）· 不再作为当前判断
            </summary>
            {historical.reverse().map((entry) => (
              <div key={entry.id} className="flex items-center gap-2 border-b border-line py-2">
                <div className="min-w-0 flex-1 break-words">
                  <p className="text-xs text-ink-muted">
                    {categories[entry.category]} ·{' '}
                    {entry.status === 'changed' ? '已变化' : '已被否定'} · {entry.reportTitle}{' '}
                    {new Date(entry.updatedAt ?? entry.at).toLocaleDateString()}
                  </p>
                  {entry.text}
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setEdit(null)
                    setDeleting(entry.id)
                  }}
                >
                  删除
                </Button>
              </div>
            ))}
          </details>
        ) : null}
        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setDeleting(null)
              setEdit({ category: 'need', certainty: 'user_fact', text: '' })
            }}
          >
            添加记忆
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setEdit(null)
              setDeleting('all')
            }}
          >
            清空当前联系人记忆
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
