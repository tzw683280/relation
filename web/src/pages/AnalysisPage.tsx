import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { requireToken, useAuthStore } from '@/features/auth/store'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { useAccountView } from '@/features/contacts/account-view'
import { reportPage, type CloudReport } from '@/features/reports/cloud'
import { CloudReportView } from '@/features/analysis/CloudReportView'
import { EvidenceDialog } from '@/features/evidence/EvidenceDialog'
import { Select } from '@/components/ui/Input'
import { Dialog } from '@/components/ui/Dialog'
import { Button } from '@/components/ui/Button'
import { linkButtonClass } from '@/components/ui/Button'
import { PageHeader } from '@/components/common/PageHeader'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { AnalysisWorkbench } from '@/features/analysis/AnalysisWorkbench'
import { routes } from '@/constants/navigation'
import { platformLabels, usePlatformStore } from '@/store/usePlatformStore'

export function AnalysisPage() {
  const platform = usePlatformStore((state) => state.platform)
  const [params] = useSearchParams()
  const integrate = params.get('mode') === 'integrate'
  const manage = integrate || params.get('mode') === 'manage'
  return (
    <>
      <PageHeader
        title={integrate ? '整合报告' : manage ? '分析与整合' : '关系档案'}
        description={
          integrate
            ? '在同一联系人或项目内选择需要综合的历史报告。'
            : manage
              ? '继续文件分析、管理批次或整合多份报告。'
              : `按来源查看${platformLabels[platform]}历史报告`
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {manage ? (
              <Link to={routes.analysis} className={linkButtonClass('secondary', 'md')}>
                返回档案
              </Link>
            ) : (
              <>
                <Link
                  to={`${routes.analysis}?mode=integrate`}
                  className={linkButtonClass('ghost', 'md')}
                >
                  整合报告
                </Link>
                <Link to={routes.memory} className={linkButtonClass('secondary', 'md')}>
                  长期记忆与画像
                </Link>
              </>
            )}
          </div>
        }
      />
      {manage ? (
        <AnalysisWorkbench integrateOnly={integrate} key={platform} />
      ) : (
        <History key={platform} platform={platform} />
      )}
    </>
  )
}

function date(value?: number | string) {
  if (!value || !Number.isFinite(new Date(value).getTime())) return '未记录'
  return new Date(value).toLocaleDateString('zh-CN')
}

function History({ platform }: { platform: 'wechat' | 'qq' }) {
  const scope = useAccountView()
  const [params, setParams] = useSearchParams()
  const reportId = params.get('report')
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const [people, setPeople] = useState<CloudContactOverview[]>([])
  const [person, setPerson] = useState('')
  const [reports, setReports] = useState<CloudReport[]>([])
  const [page, setPage] = useState(0)
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [view, setView] = useState<CloudReport | null>(null)
  const [ids, setIds] = useState<string[]>([])
  useEffect(() => {
    if (!authenticated || !scope?.view) return
    let active = true
    const token = requireToken()
    const limit = 40
    void Promise.all([
      listContactOverview(token, platform, undefined, scope.view),
      reportPage(token, limit, undefined, platform, person || undefined, page * limit, scope.view),
    ])
      .then(([contacts, result]) => {
        if (!active) return
        setPeople(contacts)
        if (reportId) {
          const match = result.items.find((r) => r.id === reportId)
          if (match) setView(match)
          else
            void reportPage(token, 1, undefined, platform, undefined, 0, scope.view, reportId)
              .then(({ items }) => {
                if (!active) return
                const item = items.find((r) => r.id === reportId)
                if (item) setView(item)
                else setError('该报告不在当前账号下，请核对登录账号或查看文件与未绑定资料。')
              })
              .catch(() => {
                if (active) setError('无法打开该报告，请检查报告是否仍存在')
              })
        }
        setReports((prev) => [
          ...new Map([...(page ? prev : []), ...result.items].map((r) => [r.id, r])).values(),
        ])
        setMore(
          result.total == null ? result.items.length === limit : (page + 1) * limit < result.total,
        )
      })
      .catch(() => {
        if (active) setError('历史报告暂时无法读取，请检查本机服务后重试。')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [platform, authenticated, person, page, reportId, scope])
  const owners = new Map(people.map((p) => [p.id, p]))
  const groups = new Map<string, CloudReport[]>()
  for (const report of reports) {
    const key = report.contactId ?? ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)?.push(report)
  }
  const owner = owners.get(view?.contactId ?? '')
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-ink">历史报告</h2>
        <Select
          aria-label="筛选联系人"
          className="max-w-64"
          value={person}
          onChange={(e) => {
            setPerson(e.target.value)
            setPage(0)
            setReports([])
            setError('')
            setLoading(true)
          }}
        >
          <option value="">
            {scope?.view === 'local' ? '文件与未绑定资料' : '当前账号全部联系人'}
          </option>
          {people
            .filter((p) => p.reportCount || p.id === person)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.displayName}
              </option>
            ))}
        </Select>
      </div>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      {[...groups].map(([key, items]) => {
        const contact = owners.get(key)
        return (
          <section key={key} className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="font-medium text-ink">
                {contact?.displayName ?? (key ? '归属待核对' : '独立文件报告')}
              </h3>
              {contact && (
                <Link
                  className="text-xs text-accent"
                  to={`${routes.contactDetail(key)}?tab=reports`}
                >
                  管理历史报告
                </Link>
              )}
            </div>
            <div className="option-group surface-plain divide-y divide-line overflow-hidden rounded-lg">
              <LiquidIndicator value={person} />
              {items.map((r) => {
                const scope = (
                  r.content as { scope?: { firstAt?: number; lastAt?: number } } | null
                )?.scope
                return (
                  <button
                    key={r.id}
                    onClick={() => setView(r)}
                    className="contact-row flex w-full flex-wrap items-center gap-3 px-4 py-4 text-left text-sm"
                  >
                    <span className="min-w-44 flex-1 text-ink">
                      {r.title}
                      <span className="mt-1 block text-xs text-ink-muted">
                        分析范围 ·{' '}
                        {scope?.firstAt || scope?.lastAt
                          ? date(scope.firstAt) + ' – ' + date(scope.lastAt)
                          : '未记录'}
                      </span>
                    </span>
                    <span className="text-xs text-ink-muted">{date(r.createdAt)} 生成</span>
                    <span className="text-xs text-accent">
                      {r.status === 'completed'
                        ? r.reportKind === 'integrated'
                          ? '已整合'
                          : '已完成'
                        : r.status}{' '}
                      ›
                    </span>
                  </button>
                )
              })}
            </div>
          </section>
        )
      })}
      <div className="text-sm text-ink-muted">
        {!authenticated ? (
          '等待连接本机服务…'
        ) : loading ? (
          '正在读取报告…'
        ) : !reports.length && !error ? (
          '还没有历史报告。可从联系人详情生成首份报告。'
        ) : more && !error ? (
          <Button
            variant="secondary"
            onClick={() => {
              setLoading(true)
              setPage((p) => p + 1)
            }}
          >
            加载更早报告
          </Button>
        ) : null}
      </div>
      <Dialog
        open={!!view}
        onClose={() => {
          setView(null)
          setIds([])
          if (reportId) setParams({}, { replace: true })
        }}
        size="lg"
        title={view?.title ?? '历史报告'}
      >
        {view && (
          <CloudReportView
            ownerId={view.contactId}
            conversationId={view.conversationId}
            content={view.content}
            identity={
              owner
                ? {
                    name: owner.displayName,
                    avatarUrl: owner.avatarUrl,
                    platform: owner.source,
                    isGroup: owner.kind === 'group',
                  }
                : null
            }
            history={
              owner ? reports.filter((r) => r.id !== view.id && r.contactId === owner.id) : []
            }
            onViewEvidence={owner ? setIds : undefined}
          />
        )}
      </Dialog>
      <EvidenceDialog
        open={ids.length > 0}
        ids={ids}
        contact={owner}
        conversationId={view?.conversationId}
        onClose={() => setIds([])}
      />
    </div>
  )
}
