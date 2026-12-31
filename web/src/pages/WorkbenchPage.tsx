import { useRef, useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

import { routes } from '@/constants/navigation'
import { sanitizeError, type SafeErrorView } from '@/lib/errors'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { maybeRepairContactAvatars } from '@/features/contacts/avatar-repair'
import { reportPage, type CloudReport } from '@/features/reports/cloud'
import { buildPortrait } from '@/features/portrait/portrait-data'
import { Button, linkButtonClass } from '@/components/ui/Button'
import { Badge } from '@/components/ui/Badge'
import { Card } from '@/components/ui/Card'
import { Icon } from '@/components/ui/Icon'
import { Spinner } from '@/components/ui/Spinner'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { PageHeader } from '@/components/common/PageHeader'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { EmptyState } from '@/components/ui/EmptyState'
import { platformLabels, usePlatformStore } from '@/store/usePlatformStore'
import { sourceUnavailable } from '@/features/contacts/source-presence'
import { useAccountView } from '@/features/contacts/account-view'

function formatDate(iso: string | null): string {
  if (!iso) return '暂无'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '暂无'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function WorkbenchPage() {
  const scope = useAccountView()
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const platform = usePlatformStore((state) => state.platform)
  const [reportTotal, setReportTotal] = useState<number>()
  const [contacts, setContacts] = useState<CloudContactOverview[] | null>(null)
  const [reports, setReports] = useState<CloudReport[]>([])
  const [error, setError] = useState<SafeErrorView | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const sequence = useRef(0)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const load = useCallback(
    async (previous?: string) => {
      const request = ++sequence.current
      if (!authenticated || !scope?.view) return
      setBusy(true)
      setNotice('')
      setError(null)
      try {
        if (previous && !(await scope.verify())) return
        const token = requireToken()
        const [overview, reportItems] = await Promise.all([
          listContactOverview(token, platform, undefined, scope.view),
          reportPage(token, 12, undefined, platform, undefined, 0, scope.view),
        ])
        // 快速来回切换平台时，丢弃已经过期的请求结果。
        if (sequence.current !== request || usePlatformStore.getState().platform !== platform)
          return
        if (previous)
          setNotice(
            JSON.stringify([overview, reportItems.items, reportItems.total]) === previous
              ? '数据没有变化'
              : '概览已更新',
          )
        setContacts(overview)
        setReports(reportItems.items)
        setReportTotal(reportItems.total)
        // 历史联系人缺头像时静默补全，无需重新导入。
        if (scope.live && overview.some((contact) => !contact.avatarUrl)) {
          void maybeRepairContactAvatars(platform, scope.view).then((repaired) => {
            if (repaired > 0 && usePlatformStore.getState().platform === platform) {
              setReloadKey((value) => value + 1)
            }
          })
        }
      } catch (cause) {
        if (request === sequence.current) setError(sanitizeError(cause))
      } finally {
        if (request === sequence.current) setBusy(false)
      }
    },
    [authenticated, platform, scope],
  )

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load, reloadKey])

  useEffect(() => {
    // 切换平台先清空上一平台的数据，避免新平台请求失败时继续统计旧平台联系人。
    const timer = window.setTimeout(() => {
      setContacts(null)
      setReports([])
      setReportTotal(undefined)
      setError(null)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [platform])

  const totalMessages = contacts?.reduce((sum, contact) => sum + contact.messageCount, 0) ?? 0
  const directCount = contacts?.filter((contact) => contact.kind === 'direct').length ?? 0
  const groupCount = contacts?.filter((contact) => contact.kind === 'group').length ?? 0
  const recentContacts = (contacts ?? [])
    .filter((contact) => Boolean(contact.lastMessageAt) && !sourceUnavailable(contact))
    .sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? ''))
    .slice(0, 3)
  const archivedContacts = (contacts ?? []).filter((contact) => sourceUnavailable(contact))
  const recentReports = [...reports]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 5)
  // 报告只带 contactId：最近动态里出现具体联系人时，用同一套头像组件补齐身份。
  const contactById = new Map((contacts ?? []).map((contact) => [contact.id, contact]))
  const latestChange = recentReports.flatMap((report) => {
    if (!report.contactId || !contactById.has(report.contactId)) return []
    const node = buildPortrait([report]).nodes.find(
      (item) => item.id === 'stages' || item.id === 'events',
    )
    return node?.evidence.length ? [{ node, report }] : []
  })[0]

  return (
    <>
      <PageHeader
        title="工作台"
        description={
          scope?.view === 'local'
            ? '查看文件导入、独立报告与未绑定的历史资料。'
            : `查看当前${platformLabels[platform]}账号的消息、历史报告与近期关系变化。`
        }
        accent="mist"
        actions={
          <>
            <span role="status" className="text-xs text-ink-muted">
              {notice}
            </span>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void load(JSON.stringify([contacts, reports, reportTotal]))}
            >
              {busy ? '正在刷新…' : '刷新'}
            </Button>
            <Link to={routes.import} className={linkButtonClass('primary', 'md')}>
              <Icon name="upload" size={17} />
              导入{platformLabels[platform]}记录
            </Link>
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
          <p className="flex items-start gap-2 text-[13px] leading-relaxed text-danger">
            <Icon name="alert" size={15} className="mt-0.5" />
            {error.message}
          </p>
          <button
            type="button"
            onClick={() => setReloadKey((value) => value + 1)}
            className="self-start text-[13px] font-medium text-accent transition-colors hover:text-accent-hover"
          >
            重新读取
          </button>
        </Card>
      ) : contacts === null ? (
        <div className="flex items-center gap-3 px-1 py-6 text-[13px] text-ink-muted">
          <Spinner size={16} />
          正在读取数据…
        </div>
      ) : (
        <div className="flex flex-col gap-8">
          <section
            aria-label="工作台概览"
            className="overview-metrics surface-plain rounded-xl px-3 py-5 sm:px-7 sm:py-6"
          >
            <dl className="grid grid-cols-3 divide-x divide-line [&>div:not(:first-child)]:pl-3 sm:[&>div:not(:first-child)]:pl-6">
              {[
                ['联系人', contacts.length, `单聊 ${directCount} · 群聊 ${groupCount}`],
                ['已保存消息', totalMessages.toLocaleString('zh-CN'), '本机记录'],
                ['关系报告', reportTotal ?? '—', '历史分析'],
              ].map(([label, value, hint]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-xs text-ink-muted">{label}</dt>
                  <dd className="my-1.5 text-[clamp(1.25rem,2.6vw,2.125rem)] font-semibold leading-tight tracking-tight break-all text-ink tabular-nums">
                    {value}
                  </dd>
                  <dd className="text-xs text-ink-muted">{hint}</dd>
                </div>
              ))}
            </dl>
          </section>

          {latestChange ? (
            <section
              aria-label="最近关系变化"
              className="recent-insight flex flex-wrap items-center justify-between gap-4 pl-5"
            >
              <div className="min-w-0 flex-1">
                <h2 className="text-xs font-semibold text-accent">最近报告中的变化</h2>
                <p className="my-1 line-clamp-2 text-[15px] leading-relaxed text-ink">
                  {latestChange.node.observation}
                </p>
                <p className="text-xs text-ink-muted">
                  {latestChange.report.contactId
                    ? contactById.get(latestChange.report.contactId)?.displayName
                    : null}{' '}
                  · {formatDate(latestChange.report.createdAt)}
                </p>
              </div>
              {latestChange.report.contactId ? (
                <Link
                  to={`${routes.contactDetail(latestChange.report.contactId)}?tab=reports&report=${latestChange.report.id}`}
                  className={linkButtonClass('secondary', 'sm')}
                >
                  查看来源报告
                </Link>
              ) : null}
            </section>
          ) : (
            <div className="border-l-2 border-accent-line pl-4 text-sm text-ink-muted">
              {recentReports.length
                ? '最近报告中暂未记录明确的阶段变化。'
                : '生成首份报告后，这里将展示有依据的关系变化。'}
            </div>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            <section aria-label="最近联系人" className="flex flex-col gap-3">
              <SectionHeading
                title="最近联系人"
                actions={
                  <Link
                    to={routes.contacts}
                    className="inline-flex items-center gap-1 text-[13px] font-medium text-accent transition-colors hover:text-accent-hover"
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
                  description="导入好友或群聊的聊天记录后，这里会显示联系人与消息统计。"
                  action={
                    <Link to={routes.import} className={linkButtonClass('secondary', 'sm')}>
                      前往导入
                    </Link>
                  }
                />
              ) : (
                <ul className="surface-plain divide-y divide-line overflow-hidden rounded-lg">
                  {recentContacts.map((contact) => (
                    <li key={contact.id}>
                      <Link
                        to={routes.contactDetail(contact.id)}
                        className="flex items-center gap-3.5 px-4 py-3.5 transition-colors duration-150 ease-[var(--ease-soft)] hover:bg-surface-muted"
                      >
                        <ContactAvatar
                          name={contact.displayName}
                          avatarUrl={contact.avatarUrl}
                          platform={contact.source}
                          size="md"
                          isGroup={contact.kind === 'group'}
                          showPlatformBadge
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-ink">
                              {contact.displayName}
                            </span>
                            <Badge tone="neutral">
                              {contact.kind === 'group' ? '群聊' : '单聊'}
                            </Badge>
                          </div>
                          <span className="truncate text-xs text-ink-muted">
                            {contact.messageCount.toLocaleString('zh-CN')} 条消息 · 最近{' '}
                            {formatDate(contact.lastMessageAt)}
                          </span>
                        </div>
                        <Icon name="chevronRight" size={15} className="text-ink-muted" />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {archivedContacts.length > 0 ? (
              <section aria-label="来源已删除的档案" className="flex flex-col gap-3">
                <SectionHeading
                  title="来源已删除的档案"
                  description="微信或 QQ 里已删除的联系人仍保留本机聊天和报告，无法再重新提取。"
                />
                <ul className="surface-plain divide-y divide-line overflow-hidden rounded-lg">
                  {archivedContacts.map((contact) => (
                    <li key={contact.id}>
                      <Link
                        to={routes.contactDetail(contact.id)}
                        className="flex items-center gap-3.5 px-4 py-3.5 transition-colors duration-150 ease-[var(--ease-soft)] hover:bg-surface-muted"
                      >
                        <ContactAvatar
                          name={contact.displayName}
                          avatarUrl={contact.avatarUrl}
                          platform={contact.source}
                          size="md"
                          isGroup={contact.kind === 'group'}
                          showPlatformBadge
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-ink">
                              {contact.displayName}
                            </span>
                            <Badge tone="warn">仅保留本机档案</Badge>
                          </div>
                          <span className="truncate text-xs text-ink-muted">
                            {contact.messageCount.toLocaleString('zh-CN')} 条消息 · 无法重新提取
                          </span>
                        </div>
                        <Icon name="chevronRight" size={15} className="text-ink-muted" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section aria-label="最近动态" className="flex flex-col gap-3">
              <SectionHeading
                title="最近动态"
                actions={
                  <Link
                    to={routes.analysis}
                    className="inline-flex items-center gap-1 text-[13px] font-medium text-accent transition-colors hover:text-accent-hover"
                  >
                    全部历史报告
                    <Icon name="chevronRight" size={14} />
                  </Link>
                }
              />
              {recentReports.length === 0 ? (
                <EmptyState
                  icon="clock"
                  title="暂无动态"
                  description="完成一次关系分析后，这里会出现报告记录。"
                />
              ) : (
                <ul className="surface-plain divide-y divide-line overflow-hidden rounded-lg">
                  {recentReports.map((report) => {
                    const content = report.content as { headline?: unknown } | null
                    const headline =
                      content && typeof content.headline === 'string'
                        ? content.headline
                        : report.title
                    const contact = report.contactId ? contactById.get(report.contactId) : undefined
                    const body = (
                      <>
                        {contact ? (
                          <ContactAvatar
                            name={contact.displayName}
                            avatarUrl={contact.avatarUrl}
                            platform={contact.source}
                            size="sm"
                            isGroup={contact.kind === 'group'}
                            showPlatformBadge
                          />
                        ) : (
                          <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
                            <Icon name="analysis" size={15} />
                          </span>
                        )}
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-[13px] font-medium text-ink">
                            {headline}
                          </span>
                          <span className="truncate text-[11px] text-ink-muted">
                            {contact ? `${contact.displayName} · ` : ''}
                            {report.modelProvider ?? '模型'}
                            {report.modelName ? ` / ${report.modelName}` : ''}
                          </span>
                        </div>
                        <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">
                          {formatDate(report.createdAt)}
                        </span>
                      </>
                    )
                    return (
                      <li key={report.id}>
                        {report.contactId ? (
                          <Link
                            to={`${routes.contactDetail(report.contactId)}?tab=reports&report=${encodeURIComponent(report.id)}`}
                            className="flex items-center gap-3 px-4 py-3 transition-colors duration-150 ease-[var(--ease-soft)] hover:bg-surface-muted"
                          >
                            {body}
                          </Link>
                        ) : (
                          <Link
                            to={`${routes.analysis}?report=${report.id}`}
                            className="flex items-center gap-3 px-4 py-3 hover:bg-surface-muted"
                          >
                            {body}
                          </Link>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          </div>
        </div>
      )}
    </>
  )
}
