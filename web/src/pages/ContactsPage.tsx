import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'

import { AppError } from '@/lib/errors'
import { routes } from '@/constants/navigation'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { linkButtonClass } from '@/components/ui/Button'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Icon } from '@/components/ui/Icon'
import { Input } from '@/components/ui/Input'
import { Tabs } from '@/components/ui/Tabs'
import { Avatar } from '@/components/common/Avatar'
import { PageHeader } from '@/components/common/PageHeader'
import { EmptyState } from '@/components/ui/EmptyState'

type Filter = 'all' | 'direct' | 'group'

const filterItems = [
  { value: 'all' as const, label: '全部' },
  { value: 'direct' as const, label: '单聊' },
  { value: 'group' as const, label: '群聊' },
]

type ContactStatus = 'analyzed' | 'pending' | 'insufficient' | 'imported'

function statusOf(contact: CloudContactOverview): ContactStatus {
  if (contact.reportCount > 0) return 'analyzed'
  if (contact.messageCount === 0) return 'imported'
  if (contact.messageCount < 10) return 'insufficient'
  return 'pending'
}

const statusCopy: Record<ContactStatus, { label: string; tone: 'success' | 'accent' | 'warn' | 'neutral' }> = {
  analyzed: { label: '已分析', tone: 'success' },
  pending: { label: '待分析', tone: 'accent' },
  insufficient: { label: '数据不足', tone: 'warn' },
  imported: { label: '已导入', tone: 'neutral' },
}

const statusRail: Record<ContactStatus, string> = {
  analyzed: 'border-l-success',
  pending: 'border-l-accent',
  insufficient: 'border-l-warn',
  imported: 'border-l-line-strong',
}

function formatTime(iso: string | null): string {
  if (!iso) return '暂无消息'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '暂无消息'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function ContactsPage() {
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [items, setItems] = useState<CloudContactOverview[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!authenticated) return
    setLoading(true)
    setError(null)
    try {
      setItems(await listContactOverview(requireToken()))
    } catch (cause) {
      setError(cause instanceof AppError ? cause.message : '读取联系人失败')
    } finally {
      setLoading(false)
    }
  }, [authenticated])

  useEffect(() => {
    // 放到下一轮事件循环，避免 effect 内同步 setState 造成级联渲染。
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const contacts = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return items.filter((contact) => {
      const matchesFilter = filter === 'all' || contact.kind === filter
      const matchesQuery =
        keyword.length === 0 ||
        contact.displayName.toLowerCase().includes(keyword) ||
        (contact.remark ?? '').toLowerCase().includes(keyword)
      return matchesFilter && matchesQuery
    })
  }, [items, filter, query])

  const counts = {
    all: items.length,
    direct: items.filter((contact) => contact.kind === 'direct').length,
    group: items.filter((contact) => contact.kind === 'group').length,
  }

  return (
    <>
      <PageHeader
        eyebrow="联系人"
        title="关系档案目录"
        description="从微信导入的联系人与群聊。"
        accent="sage"
        actions={
          <Link to={routes.import} className={linkButtonClass('primary', 'md')}>
            <Icon name="upload" size={16} />
            导入新记录
          </Link>
        }
      />

      {!authenticated ? (
        <EmptyState
          icon="lock"
          title="无法读取联系人"
          description="请通过桌面 Relation 图标启动本机服务后再试。"
        />
      ) : items.length === 0 && !loading ? (
        <EmptyState
          icon="users"
          title="还没有联系人"
          description="导入微信聊天记录后即可查看。"
          action={
            <Link to={routes.import} className={linkButtonClass('primary', 'sm')}>
              去导入微信聊天记录
            </Link>
          }
        />
      ) : (
        <>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="w-full sm:max-w-xs">
              <Input
                label="搜索联系人"
                placeholder="昵称、备注或群名"
                leadingIcon="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                type="search"
              />
            </div>
            <div className="flex items-end gap-2">
              <Tabs
                items={filterItems.map((item) => ({ ...item, count: counts[item.value] }))}
                value={filter}
                onChange={setFilter}
                label="按会话类型筛选"
                idPrefix="contacts-filter"
              />
              <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
                {loading ? '刷新中…' : '刷新'}
              </Button>
            </div>
          </div>

          {error ? (
            <p role="alert" className="flex items-center gap-1.5 text-[13px] text-danger">
              <Icon name="alert" size={14} />
              {error}
            </p>
          ) : null}

          {contacts.length === 0 ? (
            <EmptyState
              icon="search"
              title="没有匹配的联系人"
              description="换个关键词或筛选条件试试。"
              action={
                <button
                  type="button"
                  onClick={() => {
                    setQuery('')
                    setFilter('all')
                  }}
                  className={linkButtonClass('secondary', 'sm')}
                >
                  清除筛选
                </button>
              }
            />
          ) : (
            <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {contacts.map((contact) => {
                const statusKey = statusOf(contact)
                const status = statusCopy[statusKey]
                return (
                  <li key={contact.id}>
                    <Link
                      to={routes.contactDetail(contact.id)}
                      className="block h-full rounded-lg focus-visible:outline-2"
                    >
                      <Card
                        interactive
                        className={`flex h-full flex-col gap-3 border-l-2 p-4 ${statusRail[statusKey]}`}
                      >
                        <div className="flex items-start gap-3">
                          <Avatar
                            name={contact.displayName}
                            src={contact.avatarUrl}
                            size="lg"
                            shape={contact.kind === 'group' ? 'square' : 'circle'}
                            isGroup={contact.kind === 'group'}
                          />
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-sm font-semibold text-ink">
                                {contact.displayName}
                              </span>
                              <Badge tone={contact.kind === 'group' ? 'sage' : 'mist'}>
                                {contact.kind === 'group' ? '群聊' : '单聊'}
                              </Badge>
                            </div>
                            <span className="truncate text-xs text-ink-muted">
                              {contact.remark || (contact.kind === 'group' ? '微信群聊' : '微信好友')}
                            </span>
                          </div>
                          <Icon name="chevronRight" size={15} className="mt-1 text-ink-muted" />
                        </div>

                        <div className="mt-auto flex items-center justify-between gap-3 border-t border-line/70 pt-3">
                          <div className="flex flex-col gap-0.5">
                            <span className="text-[11px] text-ink-muted">
                              {contact.messageCount.toLocaleString('zh-CN')} 条消息
                            </span>
                            <span className="text-[11px] text-ink-muted/80">
                              最近：{formatTime(contact.lastMessageAt)}
                            </span>
                          </div>
                          <Badge tone={status.tone} dot>
                            {status.label}
                          </Badge>
                        </div>
                      </Card>
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      )}
    </>
  )
}
