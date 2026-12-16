import { useState } from 'react'

import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select, Textarea } from '@/components/ui/Input'
import {
  memoryCategoryOptions,
  memoryConfidenceLabels,
  memoryStatusLabels,
  type MemoryCategory,
  type MemoryConfidence,
  type MemoryEntry,
  type MemoryScope,
  type MemoryStatus,
} from '@/features/memory/api'

export interface MemoryEditorValue {
  category: MemoryCategory
  content: string
  detail: string | null
  status: MemoryStatus
  confidence: MemoryConfidence
}

export interface MemoryEditorDialogProps {
  open: boolean
  mode: 'create' | 'edit'
  scope: MemoryScope
  memory?: MemoryEntry | null
  onClose: () => void
  onSubmit: (value: MemoryEditorValue) => Promise<void>
}

const scopeLabel: Record<MemoryScope, string> = {
  self: '我的画像',
  contact: '联系人画像',
  relationship: '关系记忆',
}

function MemoryEditorForm({
  scope,
  memory,
  onClose,
  onSubmit,
}: Omit<MemoryEditorDialogProps, 'open' | 'mode'>) {
  const [category, setCategory] = useState<MemoryCategory>(memory?.category ?? 'preference')
  const [content, setContent] = useState(memory?.content ?? '')
  const [detail, setDetail] = useState(memory?.detail ?? '')
  const [status, setStatus] = useState<MemoryStatus>(memory?.status ?? 'confirmed')
  const [confidence, setConfidence] = useState<MemoryConfidence>(memory?.confidence ?? 'high')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit() {
    const text = content.trim()
    if (!text) {
      setError('请填写记忆内容。')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await onSubmit({
        category,
        content: text,
        detail: detail.trim() ? detail.trim() : null,
        status,
        confidence,
      })
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-2 rounded-md bg-surface-muted px-3 py-2 text-[12px] text-ink-muted">
          归属：{scopeLabel[scope]}
        </div>
        <Select
          label="记忆类别"
          value={category}
          onChange={(event) => setCategory(event.target.value as MemoryCategory)}
        >
          {memoryCategoryOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
        <Textarea
          label="记忆内容"
          value={content}
          onChange={(event) => setContent(event.target.value)}
          rows={4}
          maxLength={2000}
          placeholder="用一句具体、可验证的话描述，例如：TA 更习惯用语音回应长消息。"
        />
        <Textarea
          label="补充说明（可选）"
          optional
          value={detail}
          onChange={(event) => setDetail(event.target.value)}
          rows={2}
          maxLength={4000}
        />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Select
            label="当前状态"
            value={status}
            onChange={(event) => setStatus(event.target.value as MemoryStatus)}
          >
            {(['confirmed', 'observed', 'inferred', 'pending'] as MemoryStatus[]).map((value) => (
              <option key={value} value={value}>
                {memoryStatusLabels[value]}
              </option>
            ))}
          </Select>
          <Select
            label="可信程度"
            value={confidence}
            onChange={(event) => setConfidence(event.target.value as MemoryConfidence)}
          >
            {(['high', 'medium', 'low'] as MemoryConfidence[]).map((value) => (
              <option key={value} value={value}>
                {memoryConfidenceLabels[value]}
              </option>
            ))}
          </Select>
        </div>
        {error ? <p className="text-[12px] text-danger">{error}</p> : null}
      </div>
      <div className="mt-5 flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onClose} disabled={submitting}>
          取消
        </Button>
        <Button size="sm" onClick={() => void handleSubmit()} disabled={submitting}>
          {submitting ? '保存中…' : '保存'}
        </Button>
      </div>
    </>
  )
}

/** 新建/编辑记忆：编辑后由后端标记为「用户维护」，AI 推断不再覆盖。 */
export function MemoryEditorDialog(props: MemoryEditorDialogProps) {
  const { open, mode, onClose } = props
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={mode === 'create' ? '新增记忆' : '编辑记忆'}
      description="用户确认或纠正的内容会优先于 AI 推断；重要变化会保留历史版本。"
      size="md"
    >
      {/* key 保证每次打开或切换记忆时使用最新初始值，无需在 effect 中同步状态。 */}
      <MemoryEditorForm
        key={`${props.memory?.id ?? 'new'}-${mode}-${String(open)}`}
        scope={props.scope}
        memory={props.memory}
        onClose={onClose}
        onSubmit={props.onSubmit}
      />
    </Dialog>
  )
}
