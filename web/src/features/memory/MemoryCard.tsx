import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge, type BadgeTone } from '@/components/ui/Badge'
import { Icon } from '@/components/ui/Icon'
import type { CloudContactOverview } from '@/features/import/cloud'
import type { MemoryEntry, MemoryStatus } from '@/features/memory/api'

const statusTone: Record<MemoryStatus, BadgeTone> = {
  confirmed: 'accent',
  observed: 'neutral',
  inferred: 'warn',
  pending: 'amber',
}

function formatWhen(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const now = Date.now()
  const diff = now - date.getTime()
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export interface MemoryCardProps {
  memory: MemoryEntry
  contact?: CloudContactOverview | null
  showScope?: boolean
  onConfirm?: () => void
  onEdit?: () => void
  onDelete?: () => void
  onVersions?: () => void
  onEvidence?: () => void
}

/**
 * 单条长期记忆。
 * 重要信息（已确认、待确认）用低饱和状态色区分；头像只来自该记忆绑定的联系人。
 */
export function MemoryCard({
  memory,
  contact,
  showScope = false,
  onConfirm,
  onEdit,
  onDelete,
  onVersions,
  onEvidence,
}: MemoryCardProps) {
  const canConfirm = memory.status !== 'confirmed'
  return (
    <article className="flex flex-col gap-3 rounded-lg border border-line bg-surface px-4 py-3.5 shadow-card">
      <div className="flex items-start gap-3">
        {contact ? (
          <ContactAvatar
            name={contact.displayName}
            avatarUrl={contact.avatarUrl}
            platform={contact.source}
            size="sm"
            isGroup={contact.kind === 'group'}
          />
        ) : (
          <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-muted text-ink-muted">
            <Icon name={memory.scope === 'self' ? 'user' : 'persona'} size={15} />
          </span>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={statusTone[memory.status]} size="sm">
              {memory.statusLabel}
            </Badge>
            <Badge tone="outline" size="sm">
              {memory.categoryLabel}
            </Badge>
            {showScope ? (
              <Badge tone="outline" size="sm">
                {memory.scope === 'self'
                  ? '我的画像'
                  : memory.scope === 'contact'
                    ? '联系人画像'
                    : '关系记忆'}
              </Badge>
            ) : null}
            <span className="text-[11px] text-ink-muted">{memory.confidenceLabel}</span>
            {memory.origin === 'user' ? (
              <span className="text-[11px] text-accent">用户维护</span>
            ) : null}
          </div>
          <p className="text-[14px] leading-6 text-ink text-pretty">{memory.content}</p>
          {memory.detail ? (
            <p className="text-[12px] leading-5 text-ink-muted text-pretty">{memory.detail}</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-muted">
            <span className="inline-flex items-center gap-1">
              <Icon name="clock" size={12} />
              更新于 {formatWhen(memory.updatedAt)}
            </span>
            {memory.evidenceMessageIds.length > 0 ? (
              <button
                type="button"
                onClick={onEvidence}
                className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-surface-muted hover:text-ink"
              >
                <Icon name="eye" size={12} />
                {memory.evidenceMessageIds.length} 条证据
              </button>
            ) : (
              <span>暂无证据引用</span>
            )}
            {memory.status === 'pending' ? (
              <span className="text-warn">等待你确认或纠正</span>
            ) : null}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-2.5">
        {canConfirm ? (
          <button
            type="button"
            onClick={onConfirm}
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] text-ink-muted transition-colors hover:bg-accent-soft hover:text-accent"
          >
            <Icon name="check" size={13} />
            确认
          </button>
        ) : null}
        <button
          type="button"
          onClick={onEdit}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] text-ink-muted transition-colors hover:bg-surface-muted hover:text-ink"
        >
          <Icon name="persona" size={13} />
          编辑
        </button>
        <button
          type="button"
          onClick={onVersions}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] text-ink-muted transition-colors hover:bg-surface-muted hover:text-ink"
        >
          <Icon name="clock" size={13} />
          历史
        </button>
        <button
          type="button"
          onClick={onDelete}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] text-ink-muted transition-colors hover:bg-danger-soft hover:text-danger"
        >
          <Icon name="trash" size={13} />
          删除
        </button>
      </div>
    </article>
  )
}
