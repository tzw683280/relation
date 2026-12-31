import { useCallback, useEffect, useMemo, useState } from 'react'

import { requireToken, useAuthStore } from '@/features/auth/store'
import {
  createTodo,
  deleteTodo,
  listPendingCandidates,
  listTodos,
  loadTodoCounts,
  updateTodo,
} from '@/features/todos/cloud'
import { useTodoBadgeStore } from '@/features/todos/store'
import { useAccountView } from '@/features/contacts/account-view'
import { usePlatformStore } from '@/store/usePlatformStore'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { CandidateList } from '@/features/todos/CandidateList'
import { ScanPanel } from '@/features/todos/ScanPanel'
import { EvidenceDialog, TodoFormDialog, type TodoFormValue } from '@/features/todos/TodoDialogs'
import {
  todoCategoryOptions,
  todoStatusLabels,
  type ScanCandidate,
  type Todo,
  type TodoCategory,
  type TodoCounts,
  type TodoFilter,
  type TodoStatus,
} from '@/features/todos/types'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { Select } from '@/components/ui/Input'
import { StatTile } from '@/components/ui/StatTile'
import { Tabs, tabPanelProps, type TabItem } from '@/components/ui/Tabs'
import { PageHeader } from '@/components/common/PageHeader'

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

type TabValue = 'overview' | 'confirm' | 'completed' | 'shelved' | 'scan'

const statusTone: Record<TodoStatus, 'accent' | 'success' | 'warn'> = {
  pending: 'accent',
  completed: 'success',
  shelved: 'warn',
}

interface TodoCardProps {
  todo: Todo
  now: number
  busy: boolean
  /** 该待办自身关联的联系人；头像只取自这份数据。 */
  contact: CloudContactOverview | null
  onEdit: (todo: Todo) => void
  onStatus: (todo: Todo, status: TodoStatus) => void
  onDelete: (todo: Todo) => void
  onEvidence: (todo: Todo) => void
}

function TodoCard({
  todo,
  now,
  busy,
  contact,
  onEdit,
  onStatus,
  onDelete,
  onEvidence,
}: TodoCardProps) {
  const dueTimestamp = todo.dueAt ? new Date(todo.dueAt).getTime() : null
  const overdue = todo.status === 'pending' && dueTimestamp !== null && dueTimestamp < now
  const sourceName = contact?.displayName ?? todo.sourceName
  return (
    <Card className="p-4 sm:px-5">
      <div className="flex items-start gap-3">
        {todo.contactId ? (
          <ContactAvatar
            className="mt-0.5"
            name={sourceName ?? '未知来源'}
            avatarUrl={contact?.avatarUrl}
            platform={contact?.source}
            size="md"
            isGroup={todo.sourceKind === 'group'}
            showPlatformBadge
          />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold break-words text-ink">{todo.title}</h3>
            <Badge tone={statusTone[todo.status]}>{todoStatusLabels[todo.status]}</Badge>
          </div>

          {todo.description ? (
            <p className="text-[13px] whitespace-pre-wrap text-ink-soft">{todo.description}</p>
          ) : null}

          {todo.note ? <p className="text-[12px] text-ink-muted">备注：{todo.note}</p> : null}

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-muted">
            {sourceName ? (
              <span>
                {sourceName}
                {todo.sourceKind === 'group'
                  ? '（群聊）'
                  : todo.sourceKind === 'direct'
                    ? '（联系人）'
                    : ''}
              </span>
            ) : null}
            {todo.dueAt ? (
              <span className={overdue ? 'text-danger' : undefined}>
                截止：{formatDateTime(todo.dueAt)}
                {overdue ? '（已逾期）' : ''}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {todo.status === 'pending' ? (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onStatus(todo, 'completed')}
                  disabled={busy}
                >
                  标记完成
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onStatus(todo, 'shelved')}
                  disabled={busy}
                >
                  暂时搁置
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onStatus(todo, 'pending')}
                disabled={busy}
              >
                恢复为待处理
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => onEdit(todo)} disabled={busy}>
              编辑
            </Button>
            {todo.evidenceMessageIds.length > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => onEvidence(todo)} leadingIcon="chat">
                查看证据（{todo.evidenceMessageIds.length}）
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => onDelete(todo)} disabled={busy}>
              删除
            </Button>
          </div>
        </div>
      </div>
    </Card>
  )
}

export function TodosWorkbench({ contactId }: { contactId?: string } = {}) {
  const view = useAccountView()?.view
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const [now, setNow] = useState(Date.now)
  const [tab, setTab] = useState<TabValue>('overview')
  const platform = usePlatformStore((state) => state.platform)
  const [todos, setTodos] = useState<Todo[]>([])
  const [candidates, setCandidates] = useState<ScanCandidate[]>([])
  const [counts, setCounts] = useState<TodoCounts | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [filter, setFilter] = useState<TodoFilter>('pending')
  const [category, setCategory] = useState<'' | TodoCategory>('')
  const [contactFilter, setContactFilter] = useState('')
  const [busy, setBusy] = useState(false)
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<Todo | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Todo | null>(null)
  const [evidence, setEvidence] = useState<{
    ids: string[]
    conversationId?: string | null
    title?: string
    contactId?: string | null
  } | null>(null)
  const [contacts, setContacts] = useState<ReadonlyMap<string, CloudContactOverview>>(new Map())

  const load = useCallback(async () => {
    if (!authenticated) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const token = requireToken()
      const [items, pendingCandidates, countsData] = await Promise.all([
        listTodos(token, { platform, contactId, view }),
        listPendingCandidates(token, platform, contactId, view),
        loadTodoCounts(token, platform, contactId, view),
      ])
      // 快速来回切换平台时，丢弃已经过期的请求结果。
      if (usePlatformStore.getState().platform !== platform) return
      setTodos(items.filter((item) => !contactId || item.contactId === contactId))
      setCandidates(pendingCandidates.filter((item) => !contactId || item.contactId === contactId))
      setCounts(countsData)
      // 导航红点与页面数据来自同一份真实计数。
      void useTodoBadgeStore.getState().refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取待办失败')
    } finally {
      setLoading(false)
    }
  }, [authenticated, platform, contactId, view])

  useEffect(() => {
    const task = setTimeout(() => void load(), 0)
    return () => clearTimeout(task)
  }, [load])

  useEffect(() => {
    // 切换平台先清空上一平台的数据，避免请求失败时继续展示其他平台的待办与候选。
    const task = setTimeout(() => {
      setContactFilter('')
      setTodos([])
      setCandidates([])
      setCounts(null)
      setContacts(new Map())
      setError(null)
    }, 0)
    return () => clearTimeout(task)
  }, [platform])

  useEffect(() => {
    if (!authenticated) return
    let cancelled = false
    const task = window.setTimeout(() => {
      void (async () => {
        try {
          const overview = await listContactOverview(requireToken(), platform, contactId, view)
          // 快速来回切换平台时，丢弃已经过期的请求结果，避免跨平台复用头像。
          if (cancelled || usePlatformStore.getState().platform !== platform) return
          setContacts(new Map(overview.map((item) => [item.id, item])))
        } catch {
          // 联系人读取失败不影响待办本身；头像回退首字或中性图标。
          if (!cancelled) setContacts(new Map())
        }
      })()
    }, 0)
    return () => {
      cancelled = true
      window.clearTimeout(task)
    }
  }, [authenticated, platform, contactId, view])

  useEffect(() => {
    const task = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(task)
  }, [])

  const completedCount = useMemo(
    () => todos.filter((todo) => todo.status === 'completed').length,
    [todos],
  )

  const contactOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const todo of todos) {
      if (todo.contactId && todo.sourceName && !map.has(todo.contactId)) {
        map.set(todo.contactId, todo.sourceName)
      }
    }
    return [...map.entries()].map(([value, label]) => ({ value, label }))
  }, [todos])

  const visibleTodos = useMemo(() => {
    return todos.filter((todo) => {
      if (tab === 'completed' && todo.status !== 'completed') return false
      if (tab === 'shelved' && todo.status !== 'shelved') return false
      if (tab === 'overview') {
        if (filter === 'pending' && todo.status !== 'pending') return false
        if (filter === 'completed' && todo.status !== 'completed') return false
        if (filter === 'shelved' && todo.status !== 'shelved') return false
        if (filter === 'upcoming') {
          if (todo.status !== 'pending' || !todo.dueAt) return false
          const due = new Date(todo.dueAt).getTime()
          if (Number.isNaN(due) || due > now + 7 * 24 * 60 * 60 * 1000) return false
        }
      }
      if (category && todo.category !== category) return false
      if (contactFilter && todo.contactId !== contactFilter) return false
      return true
    })
  }, [todos, tab, filter, category, contactFilter, now])

  const runAction = async (action: () => Promise<void>, successMessage?: string) => {
    setBusy(true)
    setActionError(null)
    setNotice(null)
    try {
      await action()
      await load()
      if (successMessage) setNotice(successMessage)
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '操作失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  const handleSubmitForm = (value: TodoFormValue) => {
    void runAction(async () => {
      const token = requireToken()
      if (editing) {
        await updateTodo(token, editing.id, {
          title: value.title,
          description: value.description,
          dueAt: value.dueAt,
          category: value.category,
          note: value.note,
        })
      } else {
        await createTodo(token, {
          contactId,
          title: value.title,
          description: value.description,
          dueAt: value.dueAt,
          category: value.category,
          note: value.note,
        })
      }
      setFormOpen(false)
      setEditing(null)
    })
  }

  const handleStatus = (todo: Todo, status: TodoStatus) => {
    void runAction(async () => {
      await updateTodo(requireToken(), todo.id, { status })
    })
  }

  const handleDelete = () => {
    if (!deleteTarget) return
    void runAction(async () => {
      await deleteTodo(requireToken(), deleteTarget.id)
      setDeleteTarget(null)
    })
  }

  const tabItems: ReadonlyArray<TabItem<TabValue>> = [
    { value: 'overview', label: '待办总览' },
    { value: 'confirm', label: '待确认事项', count: candidates.length },
    { value: 'completed', label: '已完成事项', count: completedCount },
    { value: 'shelved', label: '已搁置事项', count: counts?.shelved ?? 0 },
    { value: 'scan', label: '扫描聊天记录' },
  ]

  return (
    <>
      {contactId ? (
        <div className="flex justify-between items-center gap-2">
          <p className="text-sm text-ink-muted">扫描结果需确认后才会加入待办。</p>
          <Button
            size="sm"
            leadingIcon="plus"
            onClick={() => {
              setEditing(null)
              setFormOpen(true)
            }}
          >
            新建待办
          </Button>
        </div>
      ) : (
        <>
          <PageHeader
            eyebrow="聊天里的下一步 · 由你确认"
            title="待办事项"
            description="从你选择的聊天记录中找出待办；确认后保留原始证据。"
            accent="amber"
            actions={
              <Button
                leadingIcon="plus"
                onClick={() => {
                  setEditing(null)
                  setFormOpen(true)
                }}
              >
                新建待办
              </Button>
            }
          />

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile label="待处理" value={counts?.pending ?? 0} accent="amber" hint="未完成" />
            <StatTile
              label="即将到期"
              value={counts?.upcoming ?? 0}
              accent="mist"
              hint="7 天内或已逾期"
            />
            <StatTile
              label="已完成"
              value={counts?.completed ?? completedCount}
              accent="sage"
              hint="可恢复为待处理"
            />
            <StatTile
              label="已搁置"
              value={counts?.shelved ?? 0}
              accent="lilac"
              hint="仍属未完成"
            />
          </div>
        </>
      )}

      <div className="flex flex-col gap-4">
        <Tabs
          items={tabItems}
          value={tab}
          onChange={setTab}
          label="待办事项分区"
          idPrefix="todos"
        />

        <div {...tabPanelProps('todos', tab)} className="flex flex-col gap-4 animate-fade-in">
          {error ? <p className="text-sm text-danger">{error}</p> : null}
          {actionError ? <p className="text-sm text-danger">{actionError}</p> : null}
          {notice ? <p className="text-sm text-success">{notice}</p> : null}

          {tab === 'overview' || tab === 'completed' || tab === 'shelved' ? (
            <>
              {tab === 'overview' ? (
                <div className="surface-plain grid gap-4 rounded-lg p-4 sm:grid-cols-2 lg:grid-cols-4">
                  <Select
                    label="状态"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value as TodoFilter)}
                  >
                    <option value="all">全部</option>
                    <option value="pending">待处理</option>
                    <option value="upcoming">即将到期</option>
                    <option value="completed">已完成</option>
                    <option value="shelved">已搁置</option>
                  </Select>
                  <Select
                    label="类别"
                    value={category}
                    onChange={(event) => setCategory(event.target.value as '' | TodoCategory)}
                  >
                    <option value="">全部类别</option>
                    {todoCategoryOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                  {!contactId && (
                    <Select
                      label="来源"
                      value={contactFilter}
                      onChange={(event) => setContactFilter(event.target.value)}
                    >
                      <option value="">全部群聊与联系人</option>
                      {contactOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </Select>
                  )}
                  <div className="flex items-end">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setFilter('all')
                        setCategory('')
                        setContactFilter('')
                      }}
                    >
                      清除筛选
                    </Button>
                  </div>
                </div>
              ) : null}

              {loading ? (
                <p className="text-sm text-ink-muted">正在读取待办…</p>
              ) : visibleTodos.length === 0 ? (
                <EmptyState
                  icon="spark"
                  title={
                    tab === 'completed'
                      ? '还没有已完成的待办'
                      : tab === 'shelved'
                        ? '还没有已搁置的待办'
                        : '当前没有符合条件的待办'
                  }
                  description={
                    tab === 'overview'
                      ? '可以调整筛选条件，或直接新建待办。'
                      : '完成或搁置任务后会出现在这里。'
                  }
                  action={
                    tab === 'overview' ? (
                      <>
                        <Button
                          size="sm"
                          onClick={() => {
                            setEditing(null)
                            setFormOpen(true)
                          }}
                        >
                          新建待办
                        </Button>
                        <Button size="sm" variant="secondary" onClick={() => setTab('scan')}>
                          扫描聊天记录
                        </Button>
                      </>
                    ) : undefined
                  }
                />
              ) : (
                <div className="flex flex-col gap-3">
                  {visibleTodos.map((todo) => (
                    <TodoCard
                      now={now}
                      key={todo.id}
                      todo={todo}
                      busy={busy}
                      contact={todo.contactId ? (contacts.get(todo.contactId) ?? null) : null}
                      onEdit={(item) => {
                        setEditing(item)
                        setFormOpen(true)
                      }}
                      onStatus={handleStatus}
                      onDelete={setDeleteTarget}
                      onEvidence={(item) =>
                        setEvidence({
                          ids: item.evidenceMessageIds,
                          title: item.title,
                          contactId: item.contactId,
                          conversationId: item.conversationId,
                        })
                      }
                    />
                  ))}
                </div>
              )}
            </>
          ) : null}

          {tab === 'confirm' ? (
            <CandidateList
              candidates={candidates}
              contacts={contacts}
              onChanged={() => void load()}
              onOpenEvidence={(ids, title, contactId, conversationId) =>
                setEvidence({ ids, title, contactId, conversationId })
              }
            />
          ) : null}

          {tab === 'scan' ? (
            <ScanPanel
              contactId={contactId}
              contacts={contacts}
              onCandidatesChanged={() => void load()}
              onGoConfirm={() => setTab('confirm')}
            />
          ) : null}
        </div>
      </div>

      <TodoFormDialog
        open={formOpen}
        onClose={() => {
          setFormOpen(false)
          setEditing(null)
        }}
        title={editing ? '编辑待办' : '新建待办'}
        submitLabel={editing ? '保存修改' : '创建待办'}
        busy={busy}
        initial={
          editing
            ? {
                title: editing.title,
                description: editing.description,
                dueAt: editing.dueAt,
                category: editing.category,
                note: editing.note,
              }
            : null
        }
        onSubmit={handleSubmitForm}
      />

      <EvidenceDialog
        conversationId={evidence?.conversationId}
        contactId={evidence?.contactId}
        open={evidence !== null}
        onClose={() => setEvidence(null)}
        ids={evidence?.ids ?? []}
        title={evidence?.title ? `原始聊天证据 · ${evidence.title}` : '原始聊天证据'}
        contact={evidence?.contactId ? (contacts.get(evidence.contactId) ?? null) : null}
      />

      <Dialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="删除待办"
        description="删除后无法恢复，但不会影响原始聊天记录。"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteTarget(null)} disabled={busy}>
              取消
            </Button>
            <Button variant="danger" onClick={handleDelete} disabled={busy}>
              确认删除
            </Button>
          </>
        }
      >
        <p className="text-sm text-ink-soft">确定删除「{deleteTarget?.title}」吗？</p>
      </Dialog>
    </>
  )
}
