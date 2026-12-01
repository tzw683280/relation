import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import { routes } from '@/constants/navigation'
import { useHelpStore } from '@/store/useHelpStore'
import { sanitizeError, type SafeErrorView } from '@/lib/errors'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { listReports, type CloudReport } from '@/features/reports/cloud'
import { linkButtonClass } from '@/components/ui/Button'
import { Badge } from '@/components/ui/Badge'
import { Card } from '@/components/ui/Card'
import { Icon, type IconName } from '@/components/ui/Icon'
import { Avatar } from '@/components/common/Avatar'
import { PageHeader } from '@/components/common/PageHeader'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { StatTile } from '@/components/ui/StatTile'
import { EmptyState } from '@/components/ui/EmptyState'

const quickLinks: ReadonlyArray<{
  title: string
  to: string
  icon: IconName
  tone: 'sage' | 'mist' | 'lilac' | 'amber'
}> = [
  { title: '关系分析', to: routes.analysis, icon: 'analysis', tone: 'lilac' },
  { title: '模型接入', to: routes.models, icon: 'key', tone: 'amber' },
]

const quickLinkTone: Record<'sage' | 'mist' | 'lilac' | 'amber', string> = {
  sage: 'bg-sage-soft text-sage',
  mist: 'bg-mist-soft text-mist',
  lilac: 'bg-lilac-soft text-lilac',
  amber: 'bg-amber-soft text-amber',
}

function formatDate(iso: string | null): string {
  if (!iso) return '暂无'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '暂无'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function WorkbenchPage() {
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const openHelp = useHelpStore((state) => state.openHelp)
  const [contacts, setContacts] = useState<CloudContactOverview[] | null>(null)
  const [reports, setReports] = useState<CloudReport[]>([])
  const [error, setError] = useState<SafeErrorView | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const load = useCallback(async () => {
    if (!authenticated) return
    setError(null)
    try {
      const token = requireToken()
      const [overview, reportItems] = await Promise.all([listContactOverview(token), listReports(token)])
      setContacts(overview)
      setReports(reportItems)
    } catch (cause) {
      setError(sanitizeError(cause))
    }
  }, [authenticated])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load, reloadKey])

  const totalMessages = contacts?.reduce((sum, contact) => sum + contact.messageCount, 0) ?? 0
  const directCount = contacts?.filter((contact) => contact.kind === 'direct').length ?? 0
  const groupCount = contacts?.filter((contact) => contact.kind === 'group').length ?? 0
  const recentContacts = (contacts ?? [])
    .filter((contact) => Boolean(contact.lastMessageAt))
    .sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? ''))
    .slice(0, 3)
  const latestMessageAt = recentContacts[0]?.lastMessageAt ?? null
  const recentReports = [...reports]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 5)

  return (
    <>
      <PageHeader
        eyebrow="工作台"
        title="把聊天记录，变成可回看的关系理解"
        description="只统计当前账号真实导入的数据。"
        accent="mist"
        actions={
          <>
            <Link to={routes.import} className={linkButtonClass('primary', 'md')}>
              <Icon name="upload" size={17} />
              导入聊天记录
            </Link>
            <button
              type="button"
              onClick={() => openHelp('privacy')}
              className={linkButtonClass('secondary', 'md')}
            >
              隐私边界
            </button>
          </>
        }
      />

      {!authenticated ? (
        <EmptyState
          icon="lock"
          title="无法读取本机数据"
          description="请通过桌面 Relation 图标启动本机服务，再刷新此页面。"
        />
      ) : error ? (
        <Card className="flex flex-col gap-2 p-5" role="alert">
          <p className="text-[12px] leading-relaxed text-danger">{error.message}</p>
          <button
            type="button"
            onClick={() => setReloadKey((value) => value + 1)}
            className="self-start text-[12px] font-medium text-accent hover:underline"
          >
            重新读取
          </button>
        </Card>
      ) : contacts === null ? (
        <Card className="flex items-center gap-3 p-5 text-[13px] text-ink-muted">
          <span className="size-4 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
          正在读取云端数据…
        </Card>
      ) : (
        <>
          <section aria-label="概览指标" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              label="联系人"
              value={contacts.length}
              accent="sage"
              hint={contacts.length > 0 ? `单聊 ${directCount} · 群聊 ${groupCount}` : '尚未导入'}
            />
            <StatTile
              label="消息总数"
              value={totalMessages.toLocaleString('zh-CN')}
              accent="mist"
              hint={totalMessages > 0 ? '云端已保存 · 幂等去重' : '导入后统计'}
            />
            <StatTile
              label="分析报告"
              value={reports.length}
              accent="lilac"
              hint={reports.length > 0 ? '每份报告绑定消息证据' : '尚未生成'}
            />
            <StatTile
              label="最近消息"
              value={latestMessageAt ? formatDate(latestMessageAt) : '—'}
              accent="amber"
              hint={latestMessageAt ? '来自已导入会话' : '暂无记录'}
            />
          </section>

          <div className="grid gap-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
            <section aria-label="最近联系人" className="flex flex-col gap-3">
              <SectionHeading
                title="最近联系人"
                actions={
                  <Link
                    to={routes.contacts}
                    className="inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:text-accent-hover"
                  >
                    全部联系人
                    <Icon name="chevronRight" size={14} />
                  </Link>
                }
              />

              {recentContacts.length === 0 ? (
                <EmptyState
                  icon="users"
                  title="还没有导入的联系人"
                  description="导入微信好友或群聊后，联系人与消息统计会出现在这里。"
                  action={
                    <Link to={routes.import} className={linkButtonClass('secondary', 'sm')}>
                      前往导入
                    </Link>
                  }
                />
              ) : (
                <ul className="flex flex-col gap-2.5">
                  {recentContacts.map((contact) => (
                    <li key={contact.id}>
                      <Link to={routes.contactDetail(contact.id)} className="block">
                        <Card
                          interactive
                          className={`flex items-center gap-3.5 border-l-2 px-4 py-3.5 ${
                            contact.kind === 'group' ? 'border-l-sage' : 'border-l-mist'
                          }`}
                        >
                          <Avatar
                            name={contact.displayName}
                            src={contact.avatarUrl}
                            size="md"
                            shape={contact.kind === 'group' ? 'square' : 'circle'}
                            isGroup={contact.kind === 'group'}
                          />
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-sm font-medium text-ink">
                                {contact.displayName}
                              </span>
                              <Badge tone={contact.kind === 'group' ? 'sage' : 'mist'}>
                                {contact.kind === 'group' ? '群聊' : '单聊'}
                              </Badge>
                            </div>
                            <span className="truncate text-xs text-ink-muted">
                              {contact.messageCount.toLocaleString('zh-CN')} 条消息 · 最近{' '}
                              {formatDate(contact.lastMessageAt)}
                            </span>
                          </div>
                          <Icon name="chevronRight" size={15} className="text-ink-muted" />
                        </Card>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-label="快捷入口" className="flex flex-col gap-3">
              <SectionHeading title="快捷入口" />
              <Card className="divide-y divide-line/70">
                {quickLinks.map((item) => (
                  <Link
                    key={item.to}
                    to={item.to}
                    className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-muted"
                  >
                    <span
                      className={`inline-flex size-8 items-center justify-center rounded-md ${quickLinkTone[item.tone]}`}
                    >
                      <Icon name={item.icon} size={15} />
                    </span>
                    <span className="flex-1 text-[13px] font-medium text-ink">{item.title}</span>
                    <Icon name="chevronRight" size={14} className="text-ink-muted" />
                  </Link>
                ))}
              </Card>
            </section>
          </div>

          <section aria-label="最近动态" className="flex flex-col gap-3">
            <SectionHeading title="最近动态" />
            {recentReports.length === 0 ? (
              <EmptyState
                icon="clock"
                title="暂无动态"
                description="完成一次关系分析后，这里会出现报告记录。"
              />
            ) : (
              <Card className="divide-y divide-line/70">
                {recentReports.map((report) => {
                  const content = report.content as { headline?: unknown } | null
                  const headline =
                    content && typeof content.headline === 'string' ? content.headline : report.title
                  const body = (
                    <>
                      <span className="mt-0.5 inline-flex size-8 items-center justify-center rounded-md bg-lilac-soft text-lilac">
                        <Icon name="analysis" size={15} />
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-[13px] font-medium text-ink">{headline}</span>
                        <span className="truncate text-[11px] text-ink-muted">
                          {report.modelProvider ?? '模型'}
                          {report.modelName ? ` / ${report.modelName}` : ''}
                        </span>
                      </div>
                      <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">
                        {formatDate(report.createdAt)}
                      </span>
                    </>
                  )
                  return report.contactId ? (
                    <Link
                      key={report.id}
                      to={routes.contactDetail(report.contactId)}
                      className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-surface-muted"
                    >
                      {body}
                    </Link>
                  ) : (
                    <div key={report.id} className="flex items-start gap-3 px-4 py-3">
                      {body}
                    </div>
                  )
                })}
              </Card>
            )}
          </section>
        </>
      )}
    </>
  )
}
