import { ReportObservations } from '@/features/memory/ReportObservations'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { ContactAvatar } from '@/components/common/ContactAvatar'
import { PageHeader } from '@/components/common/PageHeader'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { ChoiceChip } from '@/components/ui/ChoiceChip'
import { OptionGroup } from '@/components/ui/OptionGroup'
import { Dialog } from '@/components/ui/Dialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { Icon } from '@/components/ui/Icon'
import { Select } from '@/components/ui/Input'
import { Spinner } from '@/components/ui/Spinner'
import { Tabs } from '@/components/ui/Tabs'
import { resolveFeatureProvider } from '@/features/analysis/provider'
import { useAuthStore } from '@/features/auth/store'
import { EvidenceDialog } from '@/features/evidence/EvidenceDialog'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { MemoryCard } from '@/features/memory/MemoryCard'
import { MemoryEditorDialog, type MemoryEditorValue } from '@/features/memory/MemoryEditorDialog'
import { ProfileSummary } from '@/features/memory/ProfileSummary'
import {
  confirmMemory,
  createMemory,
  deleteMemory,
  fetchMemoryVersions,
  fetchProfiles,
  fetchTimeline,
  listMemories,
  memoryStatusLabels,
  patchMemory,
  reprofileMemories,
  type MemoryEntry,
  type MemoryProfile,
  type MemoryScope,
  type MemoryStatus,
  type MemoryVersion,
} from '@/features/memory/api'
import { autoUpdateMemories } from '@/features/memory/extract'
import { usePlatformStore } from '@/store/usePlatformStore'

type TabKey = 'self' | 'contact' | 'relationship' | 'timeline'

const TAB_LABELS: Record<TabKey, string> = {
  self: '我的画像',
  contact: '联系人画像',
  relationship: '关系记忆',
  timeline: '记忆时间线',
}

const TAB_ITEMS = (Object.keys(TAB_LABELS) as TabKey[]).map((value) => ({
  value,
  label: TAB_LABELS[value],
}))

function formatDate(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

/**
 * 长期记忆页面：我的画像 / 联系人画像 / 关系记忆 / 变化时间线。
 * 头像复用全局 ContactAvatar；主题与玻璃材质复用现有设计系统。
 */
export function MemoryPage() {
  const platform = usePlatformStore((state) => state.platform)
  return <MemoryContent key={platform} />
}

function MemoryContent() {
  const generation = useRef(0)
  const token = useAuthStore((state) => state.token)
  const platform = usePlatformStore((state) => state.platform)

  const [contacts, setContacts] = useState<CloudContactOverview[]>([])
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null)
  const [tab, setTab] = useState<TabKey>('self')
  const [selfMemories, setSelfMemories] = useState<MemoryEntry[]>([])
  const [contactMemories, setContactMemories] = useState<MemoryEntry[]>([])
  const [timeline, setTimeline] = useState<MemoryEntry[]>([])
  const [profiles, setProfiles] = useState<Record<string, MemoryProfile | null>>({})
  const [loadingContacts, setLoadingContacts] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<MemoryStatus | ''>('')

  const [editor, setEditor] = useState<{
    open: boolean
    mode: 'create' | 'edit'
    memory: MemoryEntry | null
  }>({ open: false, mode: 'create', memory: null })
  const [deleteTarget, setDeleteTarget] = useState<MemoryEntry | null>(null)
  const [versionsTarget, setVersionsTarget] = useState<MemoryEntry | null>(null)
  const [versions, setVersions] = useState<MemoryVersion[]>([])
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [evidence, setEvidence] = useState<{
    ids: string[]
    contactId: string | null
    contact: CloudContactOverview | null
  } | null>(null)
  const [updating, setUpdating] = useState(false)
  const [refining, setRefining] = useState(false)

  const selectedContact = useMemo(
    () => contacts.find((item) => item.id === selectedContactId) ?? null,
    [contacts, selectedContactId],
  )

  useEffect(() => {
    if (!token) return
    let active = true
    // 延迟到下一个宏任务，避免在 effect 内同步 setState 引发级联渲染。
    const timer = window.setTimeout(() => {
      setLoadingContacts(true)
      listContactOverview(token, platform)
        .then((items) => {
          if (!active) return
          setContacts(items)
          setSelectedContactId((current) => {
            if (current && items.some((item) => item.id === current)) return current
            return items[0]?.id ?? null
          })
        })
        .catch((cause: unknown) => {
          if (active) setError(cause instanceof Error ? cause.message : '联系人加载失败')
        })
        .finally(() => {
          if (active) setLoadingContacts(false)
        })
    }, 0)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [token, platform])

  const lastItems = useRef('')
  const [refreshNote, setRefreshNote] = useState('')
  const load = useCallback(
    async (manual = false) => {
      setRefreshNote('')
      const request = ++generation.current
      if (!token) return
      setLoading(true)
      setError(null)
      try {
        const [selfItems, contactItems, profileList, timelineItems] = await Promise.all([
          listMemories(token, { scope: 'self', limit: 300 }),
          selectedContactId
            ? listMemories(token, { contactId: selectedContactId, limit: 400 })
            : Promise.resolve({ items: [] as MemoryEntry[], total: 0 }),
          fetchProfiles(token, selectedContactId),
          tab === 'timeline'
            ? fetchTimeline(token, selectedContactId, 160)
            : Promise.resolve([] as MemoryEntry[]),
        ])
        if (generation.current !== request) return
        const signature = JSON.stringify([selfItems, contactItems, profileList, timelineItems])
        if (manual) setRefreshNote(signature === lastItems.current ? '记忆没有变化' : '记忆已更新')
        lastItems.current = signature
        setSelfMemories(selfItems.items)
        setContactMemories(contactItems.items)
        setTimeline(timelineItems)
        const next: Record<string, MemoryProfile | null> = {}
        for (const item of profileList) {
          next[`${item.scope}:${item.scope === 'self' ? 'self' : (selectedContactId ?? '')}`] =
            item.profile
        }
        setProfiles(next)
      } catch (cause) {
        if (generation.current === request)
          setError(cause instanceof Error ? cause.message : '长期记忆加载失败')
      } finally {
        if (generation.current === request) setLoading(false)
      }
    },
    [token, selectedContactId, tab],
  )

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const profileForTab = useMemo(() => {
    if (tab === 'self') return profiles['self:self'] ?? null
    if (tab === 'contact') return profiles[`contact:${selectedContactId ?? ''}`] ?? null
    if (tab === 'relationship') return profiles[`relationship:${selectedContactId ?? ''}`] ?? null
    return null
  }, [profiles, tab, selectedContactId])

  const sourceList = useMemo(() => {
    if (tab === 'self') return selfMemories
    if (tab === 'contact') return contactMemories.filter((item) => item.scope === 'contact')
    if (tab === 'relationship')
      return contactMemories.filter((item) => item.scope === 'relationship')
    return timeline
  }, [tab, selfMemories, contactMemories, timeline])

  const visible = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return sourceList.filter((item) => {
      if (statusFilter && item.status !== statusFilter) return false
      if (!keyword) return true
      return (
        item.content.toLowerCase().includes(keyword) ||
        item.detail?.toLowerCase().includes(keyword) ||
        item.categoryLabel.toLowerCase().includes(keyword)
      )
    })
  }, [sourceList, search, statusFilter])

  const activeScope = useMemo<MemoryScope>(() => {
    if (tab === 'relationship') return 'relationship'
    if (tab === 'contact') return 'contact'
    if (tab === 'timeline') return selectedContactId ? 'contact' : 'self'
    return 'self'
  }, [tab, selectedContactId])

  const canCreate = activeScope === 'self' || Boolean(selectedContactId)

  function openCreate() {
    setEditor({ open: true, mode: 'create', memory: null })
  }

  function openEdit(memory: MemoryEntry) {
    setEditor({ open: true, mode: 'edit', memory })
  }

  async function handleSubmitEditor(value: MemoryEditorValue) {
    const accessToken = token
    if (!accessToken) throw new Error('登录状态已失效，请重新登录。')
    if (editor.mode === 'create') {
      const scope = activeScope
      const contactId = scope === 'self' ? null : selectedContactId
      if (scope !== 'self' && !contactId) throw new Error('请先选择一个联系人。')
      await createMemory(accessToken, {
        scope,
        contactId,
        category: value.category,
        content: value.content,
        detail: value.detail,
        status: value.status,
        confidence: value.confidence,
      })
      setNotice('已新增记忆。')
    } else if (editor.memory) {
      await patchMemory(accessToken, editor.memory.id, {
        category: value.category,
        content: value.content,
        detail: value.detail,
        status: value.status,
        confidence: value.confidence,
      })
      setNotice('已保存，用户修改会优先于 AI 推断。')
    }
    await load()
  }

  async function handleConfirm(memory: MemoryEntry) {
    if (!token) return
    try {
      await confirmMemory(token, memory.id)
      setNotice('已确认该记忆。')
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '确认失败')
    }
  }

  async function handleDelete() {
    if (!token || !deleteTarget) return
    try {
      await deleteMemory(token, deleteTarget.id)
      setDeleteTarget(null)
      setNotice('已删除该记忆，画像已同步更新。')
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败')
    }
  }

  async function openVersions(memory: MemoryEntry) {
    if (!token) return
    setVersionsTarget(memory)
    setVersions([])
    setVersionsLoading(true)
    try {
      setVersions(await fetchMemoryVersions(token, memory.id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '历史版本加载失败')
    } finally {
      setVersionsLoading(false)
    }
  }

  async function handleRefine() {
    if (!token) return
    setRefining(true)
    setError(null)
    try {
      await reprofileMemories(token, selectedContactId)
      setNotice('画像已按当前记忆重新整理。')
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '整理失败')
    } finally {
      setRefining(false)
    }
  }

  async function handleUpdateFromChat() {
    if (!token || !selectedContact) return
    setUpdating(true)
    setError(null)
    setNotice(null)
    try {
      const provider = await resolveFeatureProvider('advisor')
      if (!provider) {
        throw new Error('还没有可用的模型，请先在模型管理中完成配置。')
      }
      const result = await autoUpdateMemories({
        token,
        provider,
        contactId: selectedContact.id,
        contactName: selectedContact.displayName,
        platform: selectedContact.source,
        isGroup: selectedContact.kind === 'group',
        trigger: 'manual',
      })
      if (result.skipped) {
        setNotice(result.reason ?? '暂无可更新的新消息。')
      } else {
        setNotice(
          `记忆已更新：新增 ${result.result?.created ?? 0}，更新 ${result.result?.updated ?? 0}，待确认 ${result.result?.pending ?? 0}。`,
        )
        await load()
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '更新记忆失败')
    } finally {
      setUpdating(false)
    }
  }

  const showContactPicker = tab !== 'self'
  const emptyTitle =
    tab === 'self'
      ? '还没有关于你自己的长期记忆'
      : tab === 'contact'
        ? '还没有这位联系人的画像记忆'
        : tab === 'relationship'
          ? '还没有这段关系的记忆'
          : '还没有记忆变化记录'
  const emptyDescription =
    tab === 'self'
      ? '完成一次关系分析后，Relation 会从新增聊天中提取你的稳定表达习惯与偏好。'
      : '完成分析或点击“从最近聊天更新”后，这里会逐步积累长期记忆。'

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        eyebrow="理解"
        title="长期记忆与画像"
        description="关系不只是聊天记录。这里保存关于你、联系人和双方关系的长期理解，并由你确认、纠正或删除。"
        actions={
          <>
            <span role="status" className="text-xs text-ink-muted">
              {refreshNote}
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void load(true)}
              disabled={loading}
            >
              <Icon name="database" size={14} />
              {loading ? '刷新中…' : '刷新'}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handleUpdateFromChat()}
              disabled={!selectedContact || updating}
            >
              <Icon name="spark" size={14} />
              {updating ? '更新中…' : '从最近聊天更新'}
            </Button>
            <Button size="sm" onClick={openCreate} disabled={!canCreate}>
              <Icon name="plus" size={14} />
              新建记忆
            </Button>
          </>
        }
      />

      {error ? (
        <div className="rounded-md border border-danger/25 bg-danger-soft px-4 py-3 text-[13px] text-danger">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="rounded-md border border-line bg-surface-muted px-4 py-2.5 text-[13px] text-ink-soft">
          {notice}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          items={TAB_ITEMS}
          value={tab}
          label="长期记忆分类"
          idPrefix="memory"
          onChange={(value) => {
            setTab(value)
            setSearch('')
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Icon
              name="search"
              size={14}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
            />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索记忆内容"
              className="field-inset h-9 w-48 max-w-full rounded-md border border-line pr-3 pl-8 text-[13px] text-ink placeholder:text-ink-muted focus:border-accent"
            />
          </div>
          <Select
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as MemoryStatus | '')}
            className="h-8 w-32 text-[12px]"
            aria-label="按状态筛选"
          >
            <option value="">全部状态</option>
            {(Object.keys(memoryStatusLabels) as MemoryStatus[]).map((value) => (
              <option key={value} value={value}>
                {memoryStatusLabels[value]}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {showContactPicker ? (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[12px] font-medium text-ink-muted">
              {platform === 'qq' ? 'QQ 联系人' : '微信联系人'}
            </span>
            {loadingContacts ? <Spinner size={14} /> : null}
          </div>
          {contacts.length === 0 && !loadingContacts ? (
            <p className="text-[12px] text-ink-muted">
              当前平台还没有联系人。请先在对应导入页完成{platform === 'qq' ? 'QQ' : '微信'}
              联系人导入。
            </p>
          ) : (
            <OptionGroup
              className="flex gap-2 overflow-x-auto pb-1"
              data-slot="scroll"
              value={selectedContactId ?? ''}
            >
              {contacts.map((contact) => {
                const active = contact.id === selectedContactId
                return (
                  <ChoiceChip
                    key={contact.id}
                    pressed={active}
                    onClick={() => {
                      if (contact.id !== selectedContactId) {
                        generation.current++
                        setLoading(true)
                        setEvidence(null)
                        setSelectedContactId(contact.id)
                      }
                    }}
                    className="shrink-0 gap-2 px-3 py-1.5 text-left"
                  >
                    <ContactAvatar
                      name={contact.displayName}
                      avatarUrl={contact.avatarUrl}
                      platform={contact.source}
                      size="sm"
                      isGroup={contact.kind === 'group'}
                    />
                    <span className="flex max-w-32 flex-col">
                      <span className="truncate text-[12.5px] font-medium text-ink">
                        {contact.displayName}
                      </span>
                      <span className="text-[10px] text-ink-muted">
                        {contact.reportCount > 0 ? `${contact.reportCount} 份报告` : '暂无报告'}
                      </span>
                    </span>
                  </ChoiceChip>
                )
              })}
            </OptionGroup>
          )}
        </section>
      ) : null}

      {loading ? (
        <div className="flex items-center gap-2 py-8 text-[13px] text-ink-muted">
          <Spinner size={16} />
          正在加载长期记忆…
        </div>
      ) : (
        <>
          {tab !== 'timeline' ? (
            <ProfileSummary
              title={
                tab === 'self'
                  ? '我的画像'
                  : tab === 'contact'
                    ? `${selectedContact?.displayName ?? '联系人'}的画像`
                    : '关系记忆画像'
              }
              description={
                tab === 'self'
                  ? '关于你的表达风格、沟通习惯与长期偏好。'
                  : tab === 'contact'
                    ? '只属于这位联系人的稳定特征，不会与其他联系人混用。'
                    : '你与这位联系人的互动模式、重要事件和关系变化。'
              }
              profile={profileForTab}
              emptyHint={
                tab === 'self'
                  ? '完成分析后，这里会逐步形成你的个人画像。'
                  : '完成分析或从最近聊天更新后，这里会逐步形成画像。'
              }
              refining={refining}
              onRefine={() => void handleRefine()}
              onOpenMemory={(id) => {
                const found = sourceList.find((item) => item.id === id)
                if (found) openEdit(found)
              }}
            />
          ) : null}

          {token &&
            contacts.length > 0 &&
            (tab === 'self' || (tab === 'contact' && selectedContact)) && (
              <ReportObservations
                key={tab === 'self' ? tab : selectedContactId}
                token={token}
                contacts={contacts}
                platform={platform}
                contactId={tab === 'contact' ? selectedContact?.id : undefined}
                onOpen={({ ids, contact }) => setEvidence({ ids, contact, contactId: contact.id })}
              />
            )}

          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-[13px] font-medium text-ink">
                {tab === 'timeline' ? '变化时间线' : '记忆明细'}
              </span>
              <span className="text-[11px] text-ink-muted">{visible.length} 条</span>
            </div>
            {visible.length === 0 ? (
              <EmptyState
                icon="persona"
                title={emptyTitle}
                description={emptyDescription}
                action={
                  canCreate ? (
                    <Button variant="secondary" size="sm" onClick={openCreate}>
                      新建一条记忆
                    </Button>
                  ) : null
                }
              />
            ) : (
              <div className="flex flex-col gap-2.5">
                {visible.map((memory) => (
                  <MemoryCard
                    key={memory.id}
                    memory={memory}
                    contact={
                      memory.scope === 'self' ? null : selectedContactId ? selectedContact : null
                    }
                    showScope={tab === 'timeline'}
                    onConfirm={() => void handleConfirm(memory)}
                    onEdit={() => openEdit(memory)}
                    onDelete={() => setDeleteTarget(memory)}
                    onVersions={() => void openVersions(memory)}
                    onEvidence={() =>
                      setEvidence({
                        ids: memory.evidenceMessageIds,
                        contact:
                          memory.scope === 'self'
                            ? null
                            : (contacts.find((item) => item.id === memory.contactId) ?? null),
                        contactId: memory.contactId,
                      })
                    }
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}

      <MemoryEditorDialog
        open={editor.open}
        mode={editor.mode}
        scope={editor.memory?.scope ?? activeScope}
        memory={editor.memory}
        onClose={() => setEditor((current) => ({ ...current, open: false }))}
        onSubmit={handleSubmitEditor}
      />

      <Dialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="删除这条记忆？"
        description="删除后画像与 AI 上下文会同步移除该记忆；历史版本也会一并清理。"
        size="sm"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button variant="danger" size="sm" onClick={() => void handleDelete()}>
              删除
            </Button>
          </>
        }
      >
        <p className="text-[13px] leading-6 text-ink-soft">{deleteTarget?.content}</p>
      </Dialog>

      <Dialog
        open={Boolean(versionsTarget)}
        onClose={() => setVersionsTarget(null)}
        title="记忆历史"
        description="重要变化会保留旧版本；用户修改与 AI 更新分别标记。"
        size="md"
      >
        <div className="flex flex-col gap-3">
          {versionsLoading ? (
            <div className="flex items-center gap-2 text-[13px] text-ink-muted">
              <Spinner size={15} />
              正在加载…
            </div>
          ) : versions.length === 0 ? (
            <p className="text-[13px] text-ink-muted">还没有历史版本。</p>
          ) : (
            versions.map((version) => (
              <div
                key={version.id}
                className="rounded-md border border-line bg-surface-muted/40 px-3.5 py-3"
              >
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
                  <Badge tone="outline" size="sm">
                    v{version.version}
                  </Badge>
                  <span>
                    {version.changedBy === 'user'
                      ? '用户修改'
                      : version.changedBy === 'ai'
                        ? 'AI 更新'
                        : '系统'}
                  </span>
                  <span>{formatDate(version.createdAt)}</span>
                  {version.changeReason ? <span>{version.changeReason}</span> : null}
                </div>
                <p className="mt-1.5 text-[13px] leading-6 text-ink-soft">{version.content}</p>
              </div>
            ))
          )}
        </div>
      </Dialog>

      <EvidenceDialog
        open={Boolean(evidence)}
        ids={evidence?.ids ?? []}
        contactId={evidence?.contactId}
        contact={evidence?.contact ?? null}
        onClose={() => setEvidence(null)}
      />
    </div>
  )
}
