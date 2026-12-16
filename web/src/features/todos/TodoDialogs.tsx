import { useState } from 'react'

import { todoCategoryOptions, type TodoCategory } from '@/features/todos/types'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Input, Select, Textarea } from '@/components/ui/Input'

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
export function TodoFormDialog({ open, ...props }: TodoFormDialogProps) {
  return open ? <OpenTodoForm {...props} /> : null
}

function OpenTodoForm({
  onClose,
  title,
  submitLabel,
  initial,
  busy,
  onSubmit,
}: Omit<TodoFormDialogProps, 'open'>) {
  const [titleValue, setTitleValue] = useState(initial?.title ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [dueLocal, setDueLocal] = useState(() => toLocalInput(initial?.dueAt ?? null))
  const [category, setCategory] = useState<TodoCategory>(initial?.category ?? 'other')
  const [note, setNote] = useState(initial?.note ?? '')
  const [error, setError] = useState<string | null>(null)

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
      open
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

export { EvidenceDialog } from '@/features/evidence/EvidenceDialog'
