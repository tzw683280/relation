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
import { CandidateList } from '@/features/todos/CandidateList'
import { ScanPanel } from '@/features/todos/ScanPanel'
import { EvidenceDialog, TodoFormDialog, type TodoFormValue } from '@/features/todos/TodoDialogs'
import {
  attributionLabels,
  todoCategoryLabels,
  todoCategoryOptions,
  todoStatusLabels,
  type ScanCandidate,
  type Todo,
  type TodoCategory,
  type TodoCounts,
  type TodoFilter,
  type TodoStatus,
} from '@/features/todos/types'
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
  onEdit: (todo: Todo) => void
  onStatus: (todo: Todo, status: TodoStatus) => void
  onDelete: (todo: Todo) => void
  onEvidence: (todo: Todo) => void
}

function TodoCard({ todo, now, busy, onEdit, onStatus, onDelete, onEvidence }: TodoCardProps) {
  const dueTimestamp = todo.dueAt ? new Date(todo.dueAt).getTime() : null
  const overdue =
    todo.status === 'pending' && dueTimestamp !== null && dueTimestamp < now
  return (
    <Card className="p-4">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[15px] font-medium text-ink">{todo.title}</h3>
          <Badge tone={statusTone[todo.status]}>{todoStatusLabels[todo.status]}</Badge>
          <Badge tone="outline">{todoCategoryLabels[todo.category]}</Badge>
          {todo.origin === 'scan' ? (
            <Badge tone={todo.attribution === 'uncertain' ? 'warn' : 'accent'} dot>
              {todo.attribution === 'uncertain'
                ? attributionLabels.uncertain
                : '来自聊天扫描'}
            </Badge>
          ) : null}
        </div>

        {todo.description ? (
          <p className="text-[13px] whitespace-pre-wrap text-ink-soft">{todo.description}</p>
        ) : null}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-muted">
          {todo.sourceName ? (
            <span>
              来源：{todo.sourceName}
              {todo.sourceKind === 'group' ? '（群聊）' : todo.sourceKind === 'direct' ? '（联系人）' : ''}
            </span>
          ) : (
            <span>来源：手动创建</span>
          )}
          {todo.proposer ? <span>提出者：{todo.proposer}</span> : null}
          <span className={overdue ? 'text-danger' : undefined}>
            截止：{todo.dueAt ? formatDateTime(todo.dueAt) : '未设置'}
            {overdue ? '（已逾期）' : ''}
          </span>
          <span>创建：{formatDateTime(todo.createdAt)}</span>
        </div>

        {todo.attributionReason ? (
          <p className="rounded-md bg-surface-muted/70 px-3 py-2 text-[12px] text-ink-muted">
            AI 判断依据：{todo.attributionReason}
          </p>
        ) : null}

        {todo.note ? (
          <p className="text-[12px] text-ink-muted">备注：{todo.note}</p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {todo.status === 'pending' ? (
            <>
              <Button size="sm" variant="secondary" onClick={() => onStatus(todo, 'completed')} disabled={busy}>
                标记完成
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onStatus(todo, 'shelved')} disabled={busy}>
                暂时搁置
              </Button>
            </>
          ) : (
            <Button size="sm" variant="secondary" onClick={() => onStatus(todo, 'pending')} disabled={busy}>
              恢复为待处理
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => onEdit(todo)} disabled={busy}>
            编辑
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onEvidence(todo)}
            disabled={todo.evidenceMessageIds.length === 0}
            leadingIcon="chat"
          >
            {todo.evidenceMessageIds.length > 0
              ? `查看证据（${todo.evidenceMessageIds.length}）`
              : '无聊天证据'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onDelete(todo)} disabled={busy}>
            删除
          </Button>
        </div>
      </div>
    </Card>
  )
}

export function TodosWorkbench() {
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const [now, setNow] = useState(Date.now)
  const [tab, setTab] = useState<TabValue>('overview')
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
  const [evidence, setEvidence] = useState<{ ids: string[]; title?: string } | null>(null)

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
        listTodos(token),
        listPendingCandidates(token),
        loadTodoCounts(token),
      ])
      setTodos(items)
      setCandidates(pendingCandidates)
      setCounts(countsData)
      // 导航红点与页面数据来自同一份真实计数。
      useTodoBadgeStore.setState({ uncompleted: countsData.uncompleted, loaded: true })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取待办失败')
    } finally {
      setLoading(false)
    }
  }, [authenticated])

  useEffect(() => {
    const task = setTimeout(() => void load(), 0)
    return () => clearTimeout(task)
  }, [load])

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
        <StatTile label="即将到期" value={counts?.upcoming ?? 0} accent="mist" hint="7 天内或已逾期" />
        <StatTile
          label="已完成"
          value={counts?.completed ?? completedCount}
          accent="sage"
          hint="可恢复为待处理"
        />
        <StatTile label="已搁置" value={counts?.shelved ?? 0} accent="lilac" hint="仍属未完成" />
      </div>

      <div className="flex flex-col gap-4">
        <Tabs
          items={tabItems}
          value={tab}
          onChange={setTab}
          label="待办事项分区"
          idPrefix="todos"
        />

        <div {...tabPanelProps('todos', tab)} className="flex flex-col gap-4">
          {error ? <p className="text-sm text-danger">{error}</p> : null}
          {actionError ? <p className="text-sm text-danger">{actionError}</p> : null}
          {notice ? <p className="text-sm text-success">{notice}</p> : null}

          {tab === 'overview' || tab === 'completed' || tab === 'shelved' ? (
            <>
              {tab === 'overview' ? (
                <Card tone="muted" className="grid gap-3 p-3 sm:grid-cols-2 lg:grid-cols-4">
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
                </Card>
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
                      ? '可以手动新建待办，或去「扫描聊天记录」从已导入的群聊与联系人中识别需要处理的事情。'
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
                      onEdit={(item) => {
                        setEditing(item)
                        setFormOpen(true)
                      }}
                      onStatus={handleStatus}
                      onDelete={setDeleteTarget}
                      onEvidence={(item) =>
                        setEvidence({ ids: item.evidenceMessageIds, title: item.title })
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
              onChanged={() => void load()}
              onOpenEvidence={(ids, title) => setEvidence({ ids, title })}
            />
          ) : null}

          {tab === 'scan' ? (
            <ScanPanel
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
        open={evidence !== null}
        onClose={() => setEvidence(null)}
        ids={evidence?.ids ?? []}
        title={evidence?.title ? `原始聊天证据 · ${evidence.title}` : '原始聊天证据'}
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
        <p className="text-sm text-ink-soft">
          确定删除「{deleteTarget?.title}」吗？
        </p>
      </Dialog>
    </>
  )
}
