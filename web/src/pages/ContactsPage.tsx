import { refreshProfiles } from '@/features/contacts/profile-sync'
import { sourceUnavailable } from '@/features/contacts/source-presence'
import { useRef, useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'

import { AppError } from '@/lib/errors'
import { routes } from '@/constants/navigation'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { maybeRepairContactAvatars } from '@/features/contacts/avatar-repair'
import { linkButtonClass } from '@/components/ui/Button'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Icon } from '@/components/ui/Icon'
import { Input } from '@/components/ui/Input'
import { Tabs } from '@/components/ui/Tabs'
import { useAccountView } from '@/features/contacts/account-view'
import { PlatformSwitcher } from '@/components/layout/Topbar'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { PageHeader } from '@/components/common/PageHeader'
import { EmptyState } from '@/components/ui/EmptyState'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { usePlatformStore, platformLabels } from '@/store/usePlatformStore'

type Filter = 'all' | 'direct' | 'group'

const filterItems = [
  { value: 'all' as const, label: '全部' },
  { value: 'direct' as const, label: '单聊' },
  { value: 'group' as const, label: '群聊' },
]

const platformLabelsBySource: Record<string, string> = {
  wechat: '微信',
  qq: 'QQ',
  file: '文件导入',
}

type ContactStatus = 'analyzed' | 'pending' | 'insufficient' | 'imported'

function statusOf(contact: CloudContactOverview): ContactStatus {
  if (contact.reportCount > 0) return 'analyzed'
  if (contact.messageCount === 0) return 'imported'
  if (contact.messageCount < 10) return 'insufficient'
  return 'pending'
}

const statusCopy: Record<
  ContactStatus,
  { label: string; tone: 'success' | 'accent' | 'warn' | 'neutral' }
> = {
  analyzed: { label: '已分析', tone: 'success' },
  pending: { label: '待分析', tone: 'accent' },
  insufficient: { label: '数据不足', tone: 'warn' },
  imported: { label: '已导入', tone: 'neutral' },
}

function formatTime(iso: string | null): string {
  if (!iso) return '暂无消息'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '暂无消息'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function ContactsPage() {
  const scope = useAccountView()
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const platform = usePlatformStore((state) => state.platform)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [items, setItems] = useState<CloudContactOverview[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const requestId = useRef(0)
  const [notice, setNotice] = useState('')
  const load = useCallback(
    async (sync?: CloudContactOverview[]) => {
      const request = ++requestId.current
      if (!authenticated || !scope?.view) return
      setLoading(true)
      setError(null)
      try {
        if (sync && !(await scope.verify())) return
        if (sync && scope.live) {
          setNotice('')
          try {
            const summary = await refreshProfiles(
              requireToken(),
              platform,
              sync,
              undefined,
              scope.view.slice(8),
            )
            if (request === requestId.current) setNotice(summary)
          } catch (cause) {
            if (request === requestId.current)
              setNotice(
                (cause instanceof Error ? cause.message : '同步失败') + ' · 已保留原资料，请重试',
              )
          }
        } else setNotice('')
        const nextItems = await listContactOverview(requireToken(), platform, undefined, scope.view)
        // 快速来回切换平台时，丢弃已经过期的请求结果。
        if (request !== requestId.current || usePlatformStore.getState().platform !== platform)
          return
        setItems(nextItems)
        if (sync && !scope.live)
          setNotice(
            JSON.stringify(sync) === JSON.stringify(nextItems)
              ? '本机资料没有变化'
              : '本机资料已更新',
          )
        // 历史联系人缺头像时静默补全，无需重新导入。
        if (scope.live && nextItems.some((contact) => !contact.avatarUrl)) {
          void maybeRepairContactAvatars(platform, scope.view).then((repaired) => {
            if (repaired > 0 && usePlatformStore.getState().platform === platform) {
              setReloadKey((value) => value + 1)
            }
          })
        }
      } catch (cause) {
        if (request !== requestId.current || usePlatformStore.getState().platform !== platform)
          return
        setError(cause instanceof AppError ? cause.message : '读取联系人失败')
      } finally {
        if (request === requestId.current) setLoading(false)
      }
    },
    [authenticated, platform, scope],
  )

  useEffect(() => {
    // 放到下一轮事件循环，避免 effect 内同步 setState 造成级联渲染。
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load, reloadKey])

  useEffect(() => {
    // 切换微信/QQ 时同步清空搜索、会话类型和旧平台数据，避免新平台请求失败时残留其他平台联系人。
    const timer = window.setTimeout(() => {
      setQuery('')
      setFilter('all')
      setItems([])
      setError(null)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [platform])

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
        title="联系人"
        accent="sage"
        actions={
          <div className="flex gap-2">
            <Link to={routes.todos} className={linkButtonClass('ghost', 'md')}>
              全部待办
            </Link>
            <Link to={routes.import} className={linkButtonClass('primary', 'md')}>
              <Icon name="upload" size={16} />
              导入{platformLabels[platform]}记录
            </Link>
          </div>
        }
      />
      {error && items.length === 0 && (
        <p role="alert" className="text-danger">
          {error}{' '}
          <Button disabled={loading} size="sm" variant="ghost" onClick={() => void load()}>
            重试
          </Button>
        </p>
      )}

      {!authenticated ? (
        <>
          {/* 连接后由 AccountOutlet 在账号栏提供同一个切换器。未连接时也可选择导入平台。 */}
          <div>
            <PlatformSwitcher />
          </div>
          <EmptyState
            icon="lock"
            title="无法读取联系人"
            description="请通过桌面 Relation 图标启动本机服务后再试。"
          />
        </>
      ) : items.length === 0 && !loading ? (
        <EmptyState
          icon="users"
          title={
            scope?.view === 'local'
              ? '暂无文件或未绑定联系人'
              : `此${platformLabels[platform]}账号还没有联系人`
          }
          description={
            scope?.view === 'local'
              ? '旧微信记录可在详情中确认归属。'
              : `导入${platformLabels[platform]}聊天记录后即可查看。`
          }
          action={
            <Link to={routes.import} className={linkButtonClass('primary', 'sm')}>
              去导入{platformLabels[platform]}聊天记录
            </Link>
          }
        />
      ) : (
        <>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="w-full sm:max-w-md">
                <Input
                  label={`搜索${platformLabels[platform]}联系人`}
                  placeholder={platform === 'qq' ? 'QQ 昵称、备注或群名' : '微信昵称、备注或群名'}
                  leadingIcon="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  type="search"
                />
              </div>
              <div className="flex items-end gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void load(items)}
                  disabled={loading}
                >
                  {loading ? '刷新中…' : '刷新'}
                </Button>
              </div>
            </div>
            {notice && (
              <p role="status" className="text-sm text-ink-muted">
                {notice}
              </p>
            )}
            <Tabs
              items={filterItems.map((item) => ({ ...item, count: counts[item.value] }))}
              value={filter}
              onChange={setFilter}
              label="按会话类型筛选"
              idPrefix="contacts-filter"
            />
          </div>

          {error ? (
            <p role="alert" className="flex items-center gap-1.5 text-[13px] text-danger">
              <Icon name="alert" size={14} />
              {error}
            </p>
          ) : null}

          {contacts.length === 0 ? (
            loading ? (
              <p role="status" className="flex items-center gap-2 text-[13px] text-ink-muted">
                <span className="size-3.5 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
                正在读取联系人…
              </p>
            ) : (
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
            )
          ) : (
            <div className="option-group surface-plain overflow-hidden rounded-lg">
              <LiquidIndicator value={platform} />
              <ul className="divide-y divide-line">
                {contacts.map((contact) => {
                  const statusKey = statusOf(contact)
                  const status = statusCopy[statusKey]
                  return (
                    <li key={contact.id}>
                      <Link
                        to={routes.contactDetail(contact.id)}
                        className="contact-row flex items-center gap-4 px-4 py-3.5"
                      >
                        <ContactAvatar
                          name={contact.displayName}
                          avatarUrl={contact.avatarUrl}
                          platform={contact.source}
                          size="lg"
                          isGroup={contact.kind === 'group'}
                          showPlatformBadge
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-semibold text-ink">
                              {contact.displayName}
                            </span>
                            <Badge tone={contact.kind === 'group' ? 'sage' : 'mist'}>
                              {contact.kind === 'group' ? '群聊' : '单聊'}
                            </Badge>
                            {contact.source !== platform ? (
                              <Badge tone="outline">
                                {platformLabelsBySource[contact.source] ?? contact.source}
                              </Badge>
                            ) : null}
                            {sourceUnavailable(contact) ? (
                              <Badge tone="warn">来源已删除 · 仅保留本机档案</Badge>
                            ) : null}
                          </div>
                          <span className="truncate text-[12px] text-ink-muted">
                            {contact.remark ? `备注：${contact.remark} · ` : ''}
                            {contact.messageCount.toLocaleString('zh-CN')} 条消息 · 最近{' '}
                            {formatTime(contact.lastMessageAt)}
                          </span>
                        </div>
                        <Badge tone={status.tone} dot className="shrink-0">
                          {status.label}
                        </Badge>
                        <Icon name="chevronRight" size={15} className="shrink-0 text-ink-muted" />
                      </Link>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </>
      )}
    </>
  )
}
