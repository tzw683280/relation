import { Select } from '@/components/ui/Input'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { requireToken, useAuthStore } from '@/features/auth/store'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import {
  importLegacyAdvisorHistory,
  importLegacyPersonaStyles,
  type LegacyImportResponse,
} from '@/features/legacy/cloud'
import {
  detectLegacyData,
  legacyCounts,
  type LegacyAdvisorSession,
  type LegacyPersonaProfile,
  type LegacySnapshot,
} from '@/features/legacy/detect'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { Spinner } from '@/components/ui/Spinner'
import { useToast } from '@/components/ui/Toast'

type LegacyMode = 'persona' | 'advisor'

interface Props {
  mode: LegacyMode
  /** 当前联系人页面的目标；仍需要用户在对话框里明确选择/确认。 */
  currentContact?: { id: string; displayName: string }
  onImported?: () => void
}

function formatLegacyTime(value: number | null): string {
  if (value === null) return '时间未知'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function dismissalKey(mode: LegacyMode, userId: string | null): string {
  return `relation.legacy-migration.dismissed.${mode}.${userId ?? 'anonymous'}`
}

/** 旧数据迁移需要跨平台选择目标联系人，这里显式标注平台，避免同名联系人混淆。 */
function contactOptionLabel(contact: CloudContactOverview): string {
  if (contact.source === 'qq') return `${contact.displayName}（QQ）`
  if (contact.source === 'wechat' || contact.source === 'file')
    return `${contact.displayName}（微信）`
  return `${contact.displayName}（${contact.source}）`
}

export function LegacyMigrationCard({ mode, currentContact, onImported }: Props) {
  const token = requireToken()
  const user = useAuthStore((state) => state.user)
  const toast = useToast()
  const userId = user?.id
  const [snapshot, setSnapshot] = useState<LegacySnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState(false)
  const [dismissed, setDismissed] = useState(
    () => window.localStorage.getItem(dismissalKey(mode, userId ?? null)) === '1',
  )
  const [contacts, setContacts] = useState<CloudContactOverview[]>([])
  const [contactsError, setContactsError] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [targets, setTargets] = useState<Record<string, string>>({})
  const [importing, setImporting] = useState(false)
  const [result, setResult] = useState<LegacyImportResponse | null>(null)
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const next = await detectLegacyData(userId)
      setSnapshot(next)
      const initial = new Set<string>()
      if (mode === 'persona') {
        for (const item of next.personaProfiles) {
          if (item.status === 'ok') initial.add(item.legacyId)
        }
      } else {
        for (const item of next.advisorSessions) {
          if (item.status === 'ok' && item.accountMatch !== false) initial.add(item.legacyId)
        }
      }
      setSelected(initial)
    } catch {
      setSnapshot(null)
    } finally {
      setLoading(false)
    }
  }, [mode, userId])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refresh()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [refresh])

  const counts = snapshot
    ? legacyCounts(snapshot)
    : { persona: 0, advisor: 0, unsupported: 0, simulation: 0 }
  const migratableCount = mode === 'persona' ? counts.persona : counts.advisor
  const targetFor = useCallback(
    (record: LegacyPersonaProfile): string =>
      targets[record.legacyId] ||
      (currentContact && record.contactId === currentContact.id ? currentContact.id : ''),
    [currentContact, targets],
  )
  const allTargetsReady =
    mode === 'persona'
      ? (snapshot?.personaProfiles ?? [])
          .filter((record) => selected.has(record.legacyId))
          .every((record) => Boolean(targetFor(record)))
      : true
  const canImport = !importing && selected.size > 0 && allTargetsReady

  const contactOptions = useMemo(
    () => contacts.slice().sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN')),
    [contacts],
  )

  async function openDialog() {
    setOpen(true)
    setError('')
    setResult(null)
    if (contacts.length === 0) {
      try {
        const items = await listContactOverview(token)
        setContacts(items)
        setContactsError('')
      } catch {
        setContactsError('暂时无法读取云端联系人列表，请稍后重试。')
      }
    }
  }

  function dismiss() {
    window.localStorage.setItem(dismissalKey(mode, userId ?? null), '1')
    setDismissed(true)
  }

  function toggle(legacyId: string) {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(legacyId)) next.delete(legacyId)
      else next.add(legacyId)
      return next
    })
  }

  function setTarget(legacyId: string, contactId: string) {
    setTargets((previous) => ({ ...previous, [legacyId]: contactId }))
  }

  async function runImport() {
    if (!canImport || !snapshot) return
    setImporting(true)
    setError('')
    try {
      const response =
        mode === 'persona'
          ? await importLegacyPersonaStyles(
              token,
              snapshot.personaProfiles
                .filter((item) => selected.has(item.legacyId))
                .map((record) => ({
                  record,
                  contactId: targetFor(record),
                })),
            )
          : await importLegacyAdvisorHistory(
              token,
              snapshot.advisorSessions
                .filter((item) => selected.has(item.legacyId))
                .map((record) => ({
                  record,
                  // 默认不关联联系人；只有用户明确选择才关联。
                  contactId: targets[record.legacyId] || null,
                })),
            )
      setResult(response)
      if (response.failed === 0) {
        dismiss()
        toast.show({
          title: `已迁移 ${response.imported} 条旧记录`,
          description: '本机原始记录仍然保留，没有删除。',
          tone: 'success',
        })
        onImported?.()
      } else {
        toast.show({
          title: `已迁移 ${response.imported} 条，失败 ${response.failed} 条`,
          description: '失败记录仍保留在本机，可以稍后重试。',
          tone: 'warn',
        })
      }
      await refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '迁移失败，本机记录未删除')
    } finally {
      setImporting(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 px-1 py-2 text-[11px] text-ink-muted">
        <Spinner size={14} />
        正在检查本机旧数据…
      </div>
    )
  }

  if (!snapshot || migratableCount === 0) return null

  if (dismissed && !open) {
    return (
      <button
        type="button"
        onClick={() => void openDialog()}
        className="self-start text-[11px] text-ink-muted underline decoration-line underline-offset-2 transition-colors hover:text-accent"
      >
        本机还有 {migratableCount} 条旧{mode === 'persona' ? '人物风格档案' : '顾问历史'}
        未迁移，点击处理
      </button>
    )
  }

  return (
    <>
      <Card className="flex flex-col gap-2 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="accent" dot>
            本机旧数据
          </Badge>
          <span className="text-[12px] font-medium text-ink">
            {mode === 'persona' ? '旧版人物表达风格档案' : '旧版沟通顾问历史'}
          </span>
        </div>
        <p className="text-[11px] leading-relaxed text-ink-muted">
          {mode === 'persona'
            ? `检测到本机有 ${counts.persona} 份可迁移的人物风格档案。迁移到当前账号云端后，刷新、重新登录或换浏览器仍然可以查看；本机原始记录不会删除。`
            : `检测到本机有 ${counts.advisor} 条可迁移的沟通顾问会话。迁移到当前账号云端后，顾问历史可以继续查看；本机原始记录不会删除。`}
        </p>
        {counts.unsupported > 0 ? (
          <p className="text-[11px] leading-relaxed text-warn">
            另有 {counts.unsupported} 条旧记录因无法解密或结构无法确认，不会上传，已原样保留在本机。
          </p>
        ) : null}
        {counts.simulation > 0 ? (
          <p className="text-[11px] leading-relaxed text-ink-muted">
            本机还有 {counts.simulation}{' '}
            条旧模拟会话记录。它们只保留在本机，不会上传，也不会进入真实聊天、关系档案或顾问历史。
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => void openDialog()}>
            查看并迁移
          </Button>
          <Button size="sm" variant="ghost" onClick={dismiss}>
            暂不处理
          </Button>
        </div>
      </Card>

      <Dialog
        open={open}
        onClose={() => {
          if (!importing) setOpen(false)
        }}
        title={mode === 'persona' ? '迁移旧人物风格档案' : '迁移旧顾问历史'}
        size="lg"
      >
        <div className="flex flex-col gap-3">
          <p className="text-[12px] leading-relaxed text-ink-soft">
            {mode === 'persona'
              ? '将把勾选的旧人物表达风格档案上传到当前登录账号的云端数据库，并关联到你明确选择的联系人。联系人身份不会仅凭同名自动判断。'
              : '将把勾选的旧沟通顾问会话上传到当前登录账号的云端数据库。消息顺序与时间会保留；无法确认的联系人或报告会保留为未关联历史。'}
          </p>
          <p className="rounded-md border border-line bg-surface-muted px-3 py-2 text-[11px] leading-relaxed text-ink-muted">
            本机原始记录不会被删除。无法解密、结构无法确认或属于其他本机账号的记录不会上传。
          </p>

          {contactsError ? <p className="text-[11px] text-warn">{contactsError}</p> : null}

          {mode === 'persona' ? (
            <ul
              data-slot="scroll"
              className="flex max-h-[46vh] flex-col divide-y divide-line/70 overflow-y-auto"
            >
              {snapshot.personaProfiles.map((record) => (
                <PersonaRow
                  key={record.legacyId}
                  record={record}
                  checked={selected.has(record.legacyId)}
                  target={targetFor(record)}
                  contacts={contactOptions}
                  currentContact={currentContact}
                  onToggle={() => toggle(record.legacyId)}
                  onTarget={(contactId) => setTarget(record.legacyId, contactId)}
                  disabled={importing}
                />
              ))}
            </ul>
          ) : (
            <ul
              data-slot="scroll"
              className="flex max-h-[46vh] flex-col divide-y divide-line/70 overflow-y-auto"
            >
              {snapshot.advisorSessions.map((record) => (
                <AdvisorRow
                  key={record.legacyId}
                  record={record}
                  checked={selected.has(record.legacyId)}
                  target={targets[record.legacyId] ?? ''}
                  contacts={contactOptions}
                  onToggle={() => toggle(record.legacyId)}
                  onTarget={(contactId) => setTarget(record.legacyId, contactId)}
                  disabled={importing}
                />
              ))}
            </ul>
          )}

          {result ? (
            <div className="flex flex-col gap-1 rounded-md border border-line px-3 py-2 text-[11px] leading-relaxed">
              <p className="font-medium text-ink">
                本次云端结果：导入 {result.imported} 条，已存在 {result.existing} 条，失败{' '}
                {result.failed} 条。
              </p>
              <p className="text-ink-muted">
                本机检测到的数量不代表云端成功数量；失败记录仍在本机，可以重试。
              </p>
              {result.items
                .filter((item) => item.status === 'failed')
                .slice(0, 8)
                .map((item) => (
                  <p key={item.legacyId} className="text-danger">
                    {item.reason}
                  </p>
                ))}
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-[11px] text-danger">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-ink-muted">
              已选择 {selected.size} 条
              {mode === 'persona' && !allTargetsReady ? '；每个勾选档案都需要选择关联联系人' : ''}
            </span>
            <Button
              size="sm"
              className="ml-auto"
              disabled={!canImport}
              onClick={() => void runImport()}
            >
              {importing ? '正在迁移…' : '确认上传到云端'}
            </Button>
            <Button size="sm" variant="ghost" disabled={importing} onClick={() => setOpen(false)}>
              关闭
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  )
}

function PersonaRow({
  record,
  checked,
  target,
  contacts,
  currentContact,
  onToggle,
  onTarget,
  disabled,
}: {
  record: LegacyPersonaProfile
  checked: boolean
  target: string
  contacts: CloudContactOverview[]
  currentContact?: { id: string; displayName: string }
  onToggle: () => void
  onTarget: (contactId: string) => void
  disabled: boolean
}) {
  const sameName = contacts.filter((contact) => contact.displayName === record.contactName)
  const stableMatch =
    currentContact && record.contactId && record.contactId === currentContact.id
      ? currentContact.id
      : ''
  const value = target || stableMatch
  return (
    <li className="flex flex-col gap-1.5 py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="checkbox"
          className="accent-accent"
          checked={checked}
          disabled={disabled || record.status !== 'ok'}
          onChange={onToggle}
        />
        <span className="text-[12px] font-medium text-ink">{record.contactName}</span>
        <Badge tone={record.status === 'ok' ? 'accent' : 'neutral'}>
          {record.status === 'ok' ? '可迁移' : '保留本机'}
        </Badge>
        <span className="text-[10px] text-ink-muted">
          旧档案更新于 {formatLegacyTime(record.legacyUpdatedAt)}
        </span>
      </div>
      {record.status === 'ok' ? (
        <div className="flex flex-wrap items-center gap-2 pl-6">
          <label className="text-[11px] text-ink-soft" htmlFor={`legacy-target-${record.legacyId}`}>
            关联到云端联系人
          </label>
          <Select
            id={`legacy-target-${record.legacyId}`}
            className="min-w-48 rounded-md border border-line bg-surface px-2 py-1 text-[11px] text-ink"
            value={value}
            disabled={disabled}
            onChange={(event) => onTarget(event.target.value)}
          >
            <option value="">请选择（必须手动确认）</option>
            {contacts.map((contact) => (
              <option key={contact.id} value={contact.id}>
                {contactOptionLabel(contact)}
              </option>
            ))}
          </Select>
          {sameName.length > 0 ? (
            <span className="text-[10px] text-ink-muted">
              云端有同名联系人，但不会自动视为同一个人。
            </span>
          ) : null}
        </div>
      ) : (
        <p className="pl-6 text-[10px] leading-relaxed text-ink-muted">{record.reason}</p>
      )}
    </li>
  )
}

function AdvisorRow({
  record,
  checked,
  target,
  contacts,
  onToggle,
  onTarget,
  disabled,
}: {
  record: LegacyAdvisorSession
  checked: boolean
  target: string
  contacts: CloudContactOverview[]
  onToggle: () => void
  onTarget: (contactId: string) => void
  disabled: boolean
}) {
  const selectable = record.status === 'ok' && record.accountMatch !== false
  return (
    <li className="flex flex-col gap-1.5 py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="checkbox"
          className="accent-accent"
          checked={checked}
          disabled={disabled || !selectable}
          onChange={onToggle}
        />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
          {record.problem || '旧会话缺少标题'}
        </span>
        <Badge tone={selectable ? 'accent' : 'neutral'}>
          {selectable ? `${record.messages.length} 条消息` : '保留本机'}
        </Badge>
        <span className="text-[10px] text-ink-muted">{formatLegacyTime(record.createdAt)}</span>
      </div>
      {selectable ? (
        <div className="flex flex-wrap items-center gap-2 pl-6">
          <label className="text-[11px] text-ink-soft" htmlFor={`legacy-target-${record.legacyId}`}>
            联系人
          </label>
          <Select
            id={`legacy-target-${record.legacyId}`}
            className="min-w-48 rounded-md border border-line bg-surface px-2 py-1 text-[11px] text-ink"
            value={target}
            disabled={disabled}
            onChange={(event) => onTarget(event.target.value)}
          >
            <option value="">不关联联系人（保留为未关联历史）</option>
            {contacts.map((contact) => (
              <option key={contact.id} value={contact.id}>
                {contactOptionLabel(contact)}
              </option>
            ))}
          </Select>
          <span className="text-[10px] text-ink-muted">
            {record.contactName === '未关联联系人'
              ? '旧记录没有可靠联系人归属'
              : `旧记录中的联系人：${record.contactName}`}
          </span>
        </div>
      ) : (
        <p className="pl-6 text-[10px] leading-relaxed text-ink-muted">
          {record.accountMatch === false ? '这条记录属于其他本机账号，不会迁移。' : record.reason}
        </p>
      )}
    </li>
  )
}
