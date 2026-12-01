import { useEffect, useState } from 'react'

import { requireToken } from '@/features/auth/store'
import { fetchMessagesByIds } from '@/features/evidence/cloud'
import type { CloudMessage } from '@/features/import/cloud'
import { Badge } from '@/components/ui/Badge'
import { Dialog } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'

const KIND_LABEL: Record<string, string> = {
  text: '文本',
  image: '图片',
  voice: '语音',
  video: '视频',
  file: '文件',
  sticker: '表情',
  system: '系统消息',
  app: '应用消息',
  other: '其他消息',
}

function formatTime(iso: string | null): string {
  if (!iso) return '时间未知'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 统一的原始证据查看：雷达、时间线、需求错位、阶段报告、人物风格共用。
 * 只展示服务端确认属于当前用户的消息；无法定位或没有权限时明确提示，绝不生成虚假原文。
 */
export function EvidenceDialog({
  open,
  ids,
  onClose,
}: {
  open: boolean
  ids: readonly string[]
  onClose: () => void
}) {
  const [items, setItems] = useState<CloudMessage[]>([])
  const [missing, setMissing] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let active = true
    const timer = window.setTimeout(() => {
      setLoading(true)
      setError(null)
      setItems([])
      setMissing([])
      fetchMessagesByIds(requireToken(), ids)
        .then((result) => {
          if (!active) return
          setItems(result.items)
          setMissing(result.missingIds)
        })
        .catch((cause) => {
          if (!active) return
          setError(cause instanceof Error ? cause.message : '读取原始证据失败')
        })
        .finally(() => {
          if (active) setLoading(false)
        })
    }, 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [ids, open])

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="原始聊天证据"
      description="以下内容来自你导入的真实聊天记录，只展示当前账号有权查看的消息。"
      size="lg"
    >
      {loading ? (
        <p className="flex items-center gap-2 text-[13px] text-ink-muted">
          <span className="size-4 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
          正在读取证据…
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="flex items-center gap-1 text-[12px] text-danger">
          <Icon name="alert" size={13} />
          {error}
        </p>
      ) : null}

      {!loading && !error && items.length === 0 && missing.length === 0 ? (
        <p className="text-[13px] text-ink-muted">这条结论暂时没有可回查的原始消息。</p>
      ) : null}

      {items.length > 0 ? (
        <ul className="flex flex-col divide-y divide-line/70">
          {items.map((message) => (
            <li key={message.id} className="flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
                <span className="tabular-nums">{formatTime(message.sentAt)}</span>
                <span>{message.senderIsSelf ? '我' : (message.senderName ?? '未知发送者')}</span>
                {message.contactName ? <span>· {message.contactName}</span> : null}
                <Badge tone={message.kind === 'text' ? 'neutral' : 'outline'}>
                  {KIND_LABEL[message.kind] ?? message.kind}
                </Badge>
              </div>
              <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                {message.kind === 'text'
                  ? (message.content ?? '')
                  : `[${KIND_LABEL[message.kind] ?? message.kind}] 未保存媒体内容`}
              </p>
            </li>
          ))}
        </ul>
      ) : null}

      {ids.length > 200 ? (
        <p className="mt-2 text-[11px] text-ink-muted">
          本次结论引用的证据较多，仅回查前 200 条；其余证据仍保留在报告索引中。
        </p>
      ) : null}

      {missing.length > 0 ? (
        <div className="mt-3 rounded-md border border-warn/25 bg-warn-soft px-3 py-2 text-[11px] leading-relaxed text-warn">
          有 {missing.length} 条证据消息已不存在或当前账号无权查看，Relation 不会为它们生成替代原文。
          <span className="mt-1 block break-all text-[10px] text-warn/80">{missing.join('、')}</span>
        </div>
      ) : null}
    </Dialog>
  )
}
