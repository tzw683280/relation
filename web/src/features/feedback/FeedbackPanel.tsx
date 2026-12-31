import { useCallback, useEffect, useState } from 'react'

import { requireToken } from '@/features/auth/store'
import { createFeedback, deleteFeedback, listFeedback } from '@/features/feedback/cloud'
import {
  expectedMetLabels,
  feedbackKindLabels,
  type ContactFeedback,
  type FeedbackExpectedMet,
  type FeedbackKind,
} from '@/features/feedback/types'
import type { ArchiveStageRecord } from '@/features/archive/types'
import type { CloudContactOverview } from '@/features/import/cloud'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { EmptyState } from '@/components/ui/EmptyState'
import { ChoiceChip } from '@/components/ui/ChoiceChip'
import { OptionGroup } from '@/components/ui/OptionGroup'
import { Input, Select, Textarea } from '@/components/ui/Input'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { useToast } from '@/components/ui/Toast'

function formatDateTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const pad = (item: number) => String(item).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const emptyForm = {
  kind: 'note' as FeedbackKind,
  adopted: null as boolean | null,
  sentText: '',
  reaction: '',
  expectedMet: '' as '' | FeedbackExpectedMet,
  effectivePoints: '',
  aiMisjudgements: '',
  laterUnderstanding: '',
  stageId: '',
}

/**
 * 用户现实沟通反馈：完全自愿填写。
 * 这些内容是用户主观记录，与聊天事实、AI 推测分开保存，也不会被当成对方的真实想法。
 */
export function FeedbackPanel({
  contactId,
  stages,
  contact,
}: {
  contactId: string
  stages: ArchiveStageRecord[]
  /** 反馈所属联系人；传入时在面板头部显示身份头像。 */
  contact?: CloudContactOverview | null
}) {
  const token = requireToken()
  const toast = useToast()
  const [items, setItems] = useState<ContactFeedback[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [form, setForm] = useState(emptyForm)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setItems(await listFeedback(token, contactId))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取现实反馈失败')
    } finally {
      setLoading(false)
    }
  }, [contactId, token])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void reload()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [reload])

  async function handleSave() {
    const hasContent =
      form.sentText.trim() ||
      form.reaction.trim() ||
      form.effectivePoints.trim() ||
      form.aiMisjudgements.trim() ||
      form.laterUnderstanding.trim()
    if (!hasContent && form.adopted === null && !form.expectedMet) {
      setError('请至少填写一项反馈内容。')
      return
    }
    setSaving(true)
    setError(null)
    try {
      await createFeedback(token, {
        contactId,
        kind: form.kind,
        adopted: form.adopted,
        sentText: form.sentText.trim(),
        reaction: form.reaction.trim(),
        expectedMet: form.expectedMet || null,
        effectivePoints: form.effectivePoints.trim(),
        aiMisjudgements: form.aiMisjudgements.trim(),
        laterUnderstanding: form.laterUnderstanding.trim(),
        stageId: form.stageId || null,
      })
      toast.show({
        title: '反馈已保存',
        description: '反馈会作为你的主观记录单独保存，不会混入聊天事实。',
        tone: 'success',
      })
      setForm(emptyForm)
      setOpen(false)
      await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存反馈失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(item: ContactFeedback) {
    try {
      await deleteFeedback(token, item.id)
      setItems((previous) => previous.filter((row) => row.id !== item.id))
      toast.show({ title: '反馈已删除', tone: 'info' })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除反馈失败')
    }
  }

  const stageOptions = stages.filter((stage) => stage.status === 'completed')

  const summary = {
    total: items.length,
    adopted: items.filter((item) => item.adopted === true).length,
    sent: items.filter((item) => item.sentText.trim().length > 0).length,
    achieved: items.filter((item) => item.expectedMet === 'achieved').length,
    judged: items.filter(
      (item) =>
        item.expectedMet === 'achieved' ||
        item.expectedMet === 'partial' ||
        item.expectedMet === 'not_achieved',
    ).length,
    effective: items.filter((item) => item.effectivePoints.trim().length > 0).length,
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <Card tone="muted" className="border-danger/30 px-4 py-3">
          <p role="alert" className="text-[12px] text-danger">
            {error}
          </p>
        </Card>
      ) : null}

      <Card className="flex flex-col gap-3 p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 items-start gap-3">
            {contact ? (
              <ContactAvatar
                className="mt-0.5"
                name={contact.displayName}
                avatarUrl={contact.avatarUrl}
                platform={contact.source}
                size="md"
                isGroup={contact.kind === 'group'}
                showPlatformBadge
                ring
              />
            ) : null}
            <SectionHeading
              level={3}
              title="现实沟通反馈"
              description="可选：记录真实沟通的结果与新理解。"
            />
          </div>
          <Button size="sm" variant="secondary" onClick={() => setOpen((value) => !value)}>
            {open ? '收起' : '记录一次反馈'}
          </Button>
        </div>
        <p className="text-[11px] leading-relaxed text-ink-muted">
          反馈由你主动提供，属于主观记录。它不会覆盖聊天记录事实，也不代表对方的真实想法；AI
          判断不准确时也可以在这里修正。
        </p>

        {items.length > 0 ? (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { label: '采用建议', value: summary.adopted, suffix: `/ ${summary.total}` },
              { label: '实际发送', value: summary.sent, suffix: `/ ${summary.total}` },
              {
                label: '达到预期',
                value: summary.achieved,
                suffix: summary.judged > 0 ? `/ ${summary.judged}` : '/ 暂无判断',
              },
              { label: '记录有效表达', value: summary.effective, suffix: `/ ${summary.total}` },
            ].map((stat) => (
              <div
                key={stat.label}
                className="rounded-md border border-line bg-surface-muted/40 px-3 py-2"
              >
                <p className="text-[10px] text-ink-muted">{stat.label}</p>
                <p className="mt-0.5 flex items-baseline gap-1">
                  <span className="text-lg font-semibold tabular-nums text-ink">{stat.value}</span>
                  <span className="text-[10px] text-ink-muted">{stat.suffix}</span>
                </p>
              </div>
            ))}
          </div>
        ) : null}

        {open ? (
          <div className="flex flex-col gap-3 border-t border-line pt-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Select
                label="反馈类型"
                value={form.kind}
                onChange={(event) =>
                  setForm((previous) => ({ ...previous, kind: event.target.value as FeedbackKind }))
                }
              >
                {Object.entries(feedbackKindLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
              <Select
                label="是否达到预期（可选）"
                value={form.expectedMet}
                onChange={(event) =>
                  setForm((previous) => ({
                    ...previous,
                    expectedMet: event.target.value as '' | FeedbackExpectedMet,
                  }))
                }
              >
                <option value="">不填写</option>
                {Object.entries(expectedMetLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[11px] text-ink-muted">是否采用了 AI 建议</span>
              <OptionGroup
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label="是否采用了 AI 建议"
                value={String(form.adopted)}
              >
                <ChoiceChip
                  pressed={form.adopted === true}
                  onClick={() => setForm((previous) => ({ ...previous, adopted: true }))}
                  className="h-7 px-2.5 text-[12px]"
                >
                  采用了
                </ChoiceChip>
                <ChoiceChip
                  pressed={form.adopted === false}
                  onClick={() => setForm((previous) => ({ ...previous, adopted: false }))}
                  className="h-7 px-2.5 text-[12px]"
                >
                  没有采用
                </ChoiceChip>
              </OptionGroup>
              <button
                type="button"
                className="text-[11px] text-ink-muted hover:text-ink"
                onClick={() => setForm((previous) => ({ ...previous, adopted: null }))}
              >
                清除
              </button>
            </div>

            <Textarea
              label="最终实际发送了什么（可选）"
              rows={3}
              value={form.sentText}
              onChange={(event) =>
                setForm((previous) => ({ ...previous, sentText: event.target.value }))
              }
            />
            <Textarea
              label="对方如何回应（可选）"
              rows={2}
              value={form.reaction}
              onChange={(event) =>
                setForm((previous) => ({ ...previous, reaction: event.target.value }))
              }
            />
            <Input
              label="哪些表达方式有效（可选）"
              value={form.effectivePoints}
              onChange={(event) =>
                setForm((previous) => ({ ...previous, effectivePoints: event.target.value }))
              }
            />
            <Textarea
              label="哪些 AI 判断不准确（可选）"
              rows={2}
              value={form.aiMisjudgements}
              onChange={(event) =>
                setForm((previous) => ({ ...previous, aiMisjudgements: event.target.value }))
              }
            />
            <Textarea
              label="后来对这件事有什么新理解（可选）"
              rows={2}
              value={form.laterUnderstanding}
              onChange={(event) =>
                setForm((previous) => ({ ...previous, laterUnderstanding: event.target.value }))
              }
            />
            {stageOptions.length > 0 ? (
              <Select
                label="关联阶段（可选）"
                value={form.stageId}
                onChange={(event) =>
                  setForm((previous) => ({ ...previous, stageId: event.target.value }))
                }
              >
                <option value="">不关联具体阶段</option>
                {stageOptions.map((stage) => (
                  <option key={stage.id} value={stage.id}>
                    阶段 {stage.stageIndex} ·{' '}
                    {stage.rangeStart ? formatDateTime(stage.rangeStart) : '时间未知'}
                  </option>
                ))}
              </Select>
            ) : null}

            <Button
              size="md"
              className="self-start"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? '保存中…' : '保存反馈'}
            </Button>
          </div>
        ) : null}
      </Card>

      {loading ? (
        <Card className="flex items-center gap-3 p-5 text-[13px] text-ink-muted">
          <span className="size-4 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
          正在读取反馈…
        </Card>
      ) : items.length === 0 ? (
        <EmptyState icon="chat" title="还没有现实反馈" description="完全自愿，不影响其他分析。" />
      ) : (
        <div className="flex flex-col gap-2">
          {items.map((item) => (
            <Card key={item.id} className="flex flex-col gap-2 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="accent">用户提供</Badge>
                <Badge tone="outline">{feedbackKindLabels[item.kind]}</Badge>
                {item.adopted !== null ? (
                  <Badge tone={item.adopted ? 'success' : 'neutral'}>
                    {item.adopted ? '采用了建议' : '没有采用'}
                  </Badge>
                ) : null}
                {item.expectedMet ? (
                  <Badge tone={item.expectedMet === 'achieved' ? 'success' : 'neutral'}>
                    {expectedMetLabels[item.expectedMet]}
                  </Badge>
                ) : null}
                <span className="text-[11px] text-ink-muted">{formatDateTime(item.createdAt)}</span>
                <button
                  type="button"
                  className="ml-auto text-[11px] text-ink-muted hover:text-danger"
                  onClick={() => void handleDelete(item)}
                >
                  删除
                </button>
              </div>
              {item.sentText ? (
                <p className="text-[12px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                  实际发送：{item.sentText}
                </p>
              ) : null}
              {item.reaction ? (
                <p className="text-[12px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                  对方回应：{item.reaction}
                </p>
              ) : null}
              {item.effectivePoints ? (
                <p className="text-[12px] text-ink-soft">有效表达：{item.effectivePoints}</p>
              ) : null}
              {item.aiMisjudgements ? (
                <p className="text-[12px] text-ink-soft">AI 判断不准确：{item.aiMisjudgements}</p>
              ) : null}
              {item.laterUnderstanding ? (
                <p className="text-[12px] text-ink-soft">新的理解：{item.laterUnderstanding}</p>
              ) : null}
            </Card>
          ))}
        </div>
      )}
    </div>
  )
}
