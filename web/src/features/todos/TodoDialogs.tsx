import { useEffect, useState } from 'react'

import { requireToken } from '@/features/auth/store'
import { loadEvidenceMessages } from '@/features/todos/cloud'
import { todoCategoryOptions, type TodoCategory } from '@/features/todos/types'
import type { CloudMessage } from '@/features/import/cloud'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Input, Select, Textarea } from '@/components/ui/Input'
import { Spinner } from '@/components/ui/Spinner'

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

function formatMessageTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '时间缺失'
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

export interface TodoFormValue {
  title: string
  description: string
  dueAt: string | null
  category: TodoCategory
  note: string | null
}

export interface TodoFormDialogProps {
  open: boolean
  onClose: () => void
  title: string
  submitLabel: string
  initial?: Partial<TodoFormValue> | null
  busy?: boolean
  onSubmit: (value: TodoFormValue) => void
}

/** 新建/编辑待办与修改候选内容共用的表单。 */
export function TodoFormDialog({
  open,
  onClose,
  title,
  submitLabel,
  initial,
  busy,
  onSubmit,
}: TodoFormDialogProps) {
  const [titleValue, setTitleValue] = useState('')
  const [description, setDescription] = useState('')
  const [dueLocal, setDueLocal] = useState('')
  const [category, setCategory] = useState<TodoCategory>('other')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setTitleValue(initial?.title ?? '')
    setDescription(initial?.description ?? '')
    setDueLocal(toLocalInput(initial?.dueAt ?? null))
    setCategory(initial?.category ?? 'other')
    setNote(initial?.note ?? '')
    setError(null)
    // 只在对话框打开时初始化，避免父组件重渲染重置用户正在输入的内容。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const handleSubmit = () => {
    const trimmed = titleValue.trim()
    if (!trimmed) {
      setError('请填写任务标题')
      return
    }
    let dueAt: string | null = null
    if (dueLocal.trim()) {
      const date = new Date(dueLocal)
      if (Number.isNaN(date.getTime())) {
        setError('截止时间格式不正确')
        return
      }
      dueAt = date.toISOString()
    }
    setError(null)
    onSubmit({
      title: trimmed,
      description: description.trim(),
      dueAt,
      category,
      note: note.trim() ? note.trim() : null,
    })
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      size="md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button onClick={handleSubmit} disabled={busy}>
            {busy ? '保存中…' : submitLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Input
          label="任务标题"
          value={titleValue}
          onChange={(event) => setTitleValue(event.target.value)}
          placeholder="例如：周五前提交课程作业"
          maxLength={200}
        />
        <Textarea
          label="任务描述"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="补充需要做什么、交付什么"
          maxLength={4000}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Select
            label="任务类别"
            value={category}
            onChange={(event) => setCategory(event.target.value as TodoCategory)}
          >
            {todoCategoryOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
          <Input
            label="截止时间"
            type="datetime-local"
            value={dueLocal}
            onChange={(event) => setDueLocal(event.target.value)}
            hint="不确定时可以留空"
          />
        </div>
        <Textarea
          label="个人备注"
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="只给自己看的补充说明"
          maxLength={2000}
          optional
        />
        {error ? <p className="text-xs text-danger">{error}</p> : null}
      </div>
    </Dialog>
  )
}

export interface EvidenceDialogProps {
  open: boolean
  onClose: () => void
  ids: string[]
  title?: string
}

/** 聊天证据：只展示真实消息原文，缺失消息明确标注。 */
export function EvidenceDialog({ open, onClose, ids, title = '原始聊天证据' }: EvidenceDialogProps) {
  const [items, setItems] = useState<CloudMessage[]>([])
  const [missing, setMissing] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setItems([])
    setMissing([])
    void (async () => {
      try {
        const token = requireToken()
        const result = await loadEvidenceMessages(token, ids)
        if (cancelled) return
        setItems(result.items)
        setMissing(result.missingIds)
      } catch (cause) {
        if (cancelled) return
        setError(cause instanceof Error ? cause.message : '读取聊天证据失败')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, ids])

  return (
    <Dialog open={open} onClose={onClose} title={title} size="lg">
      {loading ? (
        <div className="flex items-center gap-2 py-6 text-sm text-ink-muted">
          <Spinner /> 正在读取原始消息…
        </div>
      ) : error ? (
        <p className="text-sm text-danger">{error}</p>
      ) : items.length === 0 && missing.length === 0 ? (
        <p className="text-sm text-ink-muted">这条待办没有关联的原始聊天证据。</p>
      ) : (
        <div className="flex flex-col gap-3">
          {missing.length > 0 ? (
            <p className="rounded-md border border-warn/20 bg-warn-soft/70 px-3 py-2 text-xs text-warn">
              有 {missing.length} 条证据消息已不存在，未展示以免伪造内容。
            </p>
          ) : null}
          {items.map((message) => (
            <div key={message.id} className="rounded-md border border-line bg-surface-muted/60 p-3">
              <div className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                <Badge tone={message.senderIsSelf ? 'accent' : 'neutral'}>
                  {message.senderIsSelf ? '我' : (message.senderName ?? '未知发送者')}
                </Badge>
                <span>{formatMessageTime(message.sentAt)}</span>
                {message.kind !== 'text' ? <span>（{message.kind}）</span> : null}
              </div>
              <p className="mt-2 text-[13px] whitespace-pre-wrap text-ink">
                {message.content?.trim() ? message.content : '（这条消息没有文字内容）'}
              </p>
            </div>
          ))}
        </div>
      )}
    </Dialog>
  )
}
