import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'

import { AppError } from '@/lib/errors'
import { routes } from '@/constants/navigation'
import { currentToken, requireToken, useAuthStore } from '@/features/auth/store'
import {
  deleteCloudContact,
  listCloudMessages,
  listContactOverview,
  type CloudContactOverview,
  type CloudMessage,
} from '@/features/import/cloud'
import { deleteReport, listReports, type CloudReport } from '@/features/reports/cloud'
import { CloudReportView } from '@/features/analysis/CloudReportView'
import { ContactReportDialog } from '@/features/analysis/ContactReportDialog'
import { ArchivePanel } from '@/features/archive/ArchivePanel'
import { exportConversation, type ExportFormat } from '@/features/export/conversation-export'
import { getMediaStats, type MediaStats } from '@/features/media/api'
import { ContactMediaPanel } from '@/features/media/ContactMediaPanel'
import { Badge } from '@/components/ui/Badge'
import { Button, linkButtonClass } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'
import { Input, Select } from '@/components/ui/Input'
import { TodosWorkbench } from '@/features/todos/TodosWorkbench'
import { StatTile } from '@/components/ui/StatTile'
import { EmptyState } from '@/components/ui/EmptyState'
import { Tabs, tabPanelProps, type TabItem } from '@/components/ui/Tabs'
import { useToast } from '@/components/ui/Toast'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { PageHeader } from '@/components/common/PageHeader'
import { EvidenceDialog } from '@/features/evidence/EvidenceDialog'
import { usePlatformStore } from '@/store/usePlatformStore'

const ContactPortrait = lazy(() =>
  import('@/features/portrait/ContactPortrait').then(({ ContactPortrait }) => ({
    default: ContactPortrait,
  })),
)

type DetailTab = 'overview' | 'media' | 'archive' | 'timeline' | 'todos' | 'reports'

const tabItems: ReadonlyArray<TabItem<DetailTab>> = [
  { value: 'overview', label: '人物画像' },
  { value: 'media', label: '媒体' },
  { value: 'archive', label: '关系档案' },
  { value: 'todos', label: '待办事项' },
  { value: 'timeline', label: '聊天记录' },
  { value: 'reports', label: '历史报告' },
]

const KIND_LABEL: Record<string, string> = {
  text: '文本',
  image: '图片',
  voice: '语音',
  video: '视频',
  file: '文件',
  sticker: '表情',
  system: '系统消息',
  app: '应用消息',
  other: '其他消息',
}

function formatTime(iso: string | null): string {
  if (!iso) return '暂无'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '暂无'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function statusOf(contact: CloudContactOverview): {
  label: string
  tone: 'success' | 'accent' | 'warn' | 'neutral'
} {
  if (contact.reportCount > 0) return { label: '已分析', tone: 'success' }
  if (contact.messageCount === 0) return { label: '已导入', tone: 'neutral' }
  if (contact.messageCount < 10) return { label: '数据不足', tone: 'warn' }
  return { label: '待分析', tone: 'accent' }
}

export function ContactDetailPage() {
  const { contactId } = useParams<{ contactId: string }>()
  return <ContactDetail key={contactId} contactId={contactId} />
}

function ContactDetail({ contactId }: { contactId?: string }) {
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const toast = useToast()
  const [tab, setTab] = useState<DetailTab>(() => {
    const initial = params.get('tab')
    return initial === 'todos' || initial === 'reports' || initial === 'archive'
      ? initial
      : 'overview'
  })
  const [contact, setContact] = useState<CloudContactOverview | null>(null)
  const [messages, setMessages] = useState<CloudMessage[]>([])
  const [reports, setReports] = useState<CloudReport[]>([])
  const [mediaStats, setMediaStats] = useState<MediaStats | null>(null)
  const [selectedReport, setViewingReport] = useState<CloudReport | null>(null)
  const viewingReport =
    selectedReport ?? reports.find((report) => report.id === params.get('report')) ?? null
  const [reportDialogOpen, setReportDialogOpen] = useState(() => params.get('analyze') === '1')
  const [evidenceIds, setEvidenceIds] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [exportOpen, setExportOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<ExportFormat>('txt')
  const [exportStart, setExportStart] = useState('')
  const [exportEnd, setExportEnd] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  const [deleteContactOpen, setDeleteContactOpen] = useState(false)
  const [deletingContact, setDeletingContact] = useState(false)
  const [deleteContactError, setDeleteContactError] = useState<string | null>(null)
  const [reportToDelete, setReportToDelete] = useState<CloudReport | null>(null)
  const [deletingReport, setDeletingReport] = useState(false)
  const [deleteReportError, setDeleteReportError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!authenticated || !contactId) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const token = requireToken()
      const [overview, reportItems] = await Promise.all([
        listContactOverview(token),
        listReports(token, 200, undefined, undefined, contactId),
      ])
      const found = overview.find((item) => item.id === contactId) ?? null
      setContact(found)
      setReports(reportItems.filter((report) => report.contactId === contactId))
      // 媒体统计失败不阻断联系人详情，只是不显示媒体数量。
      setMediaStats(found ? await getMediaStats(token, contactId).catch(() => null) : null)
    } catch (cause) {
      setError(cause instanceof AppError ? cause.message : '读取联系人失败')
    } finally {
      setLoading(false)
    }
  }, [authenticated, contactId])

  useEffect(() => {
    // 放到下一轮事件循环，避免 effect 内同步 setState 造成级联渲染。
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const conversationId = contact?.conversationIds[0]
  useEffect(() => {
    if (!conversationId || tab !== 'timeline' || contact?.needsReview) return
    let active = true
    void listCloudMessages(requireToken(), { conversationId, limit: 200 })
      .then((page) => {
        if (active) setMessages(page.items)
      })
      .catch(() => {
        if (active) setError('读取聊天记录失败')
      })
    return () => {
      active = false
    }
  }, [conversationId, tab, contact?.needsReview])
  const status = contact ? statusOf(contact) : null

  async function handleExport() {
    if (!contact) return
    setExporting(true)
    setExportError(null)
    try {
      const result = await exportConversation({
        token: requireToken(),
        contact: { id: contact.id, displayName: contact.displayName, kind: contact.kind },
        format: exportFormat,
        start: exportStart ? new Date(exportStart).toISOString() : undefined,
        end: exportEnd ? new Date(exportEnd).toISOString() : undefined,
      })
      setExportOpen(false)
      toast.show({
        title: `已导出 ${result.count} 条消息`,
        description:
          result.method === 'picker'
            ? `文件：${result.fileName}`
            : `浏览器已下载：${result.fileName}`,
        tone: 'success',
      })
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') {
        setExportError(null)
        return
      }
      setExportError(cause instanceof Error ? cause.message : '导出失败')
    } finally {
      setExporting(false)
    }
  }

  async function handleDeleteContact() {
    if (!contact) return
    setDeletingContact(true)
    setDeleteContactError(null)
    try {
      await deleteCloudContact(requireToken(), contact.id)
      setDeleteContactOpen(false)
      toast.show({
        title: '联系人及其关联数据已删除',
        description: '已删除该联系人的聊天记录、报告、分析进度与待办；不影响其他联系人。',
        tone: 'success',
      })
      void navigate(routes.contacts)
    } catch (cause) {
      setDeleteContactError(cause instanceof Error ? cause.message : '删除联系人失败')
    } finally {
      setDeletingContact(false)
    }
  }

  async function handleDeleteReport() {
    if (!reportToDelete) return
    setDeletingReport(true)
    setDeleteReportError(null)
    try {
      await deleteReport(requireToken(), reportToDelete.id)
      setReports((items) => items.filter((item) => item.id !== reportToDelete.id))
      if (viewingReport?.id === reportToDelete.id) setViewingReport(null)
      setReportToDelete(null)
      toast.show({
        title: '报告已删除',
        description: '仅删除这一份报告，联系人与聊天记录不受影响。',
      })
    } catch (cause) {
      setDeleteReportError(cause instanceof Error ? cause.message : '删除报告失败')
    } finally {
      setDeletingReport(false)
    }
  }

  if (!authenticated) {
    return (
      <div className="flex flex-col gap-5">
        <PageHeader
          eyebrow="联系人"
          title="无法读取联系人"
          description="数据保存在本机 Relation 服务中。"
        />
        <EmptyState
          icon="lock"
          title="本机服务未连接"
          description="请通过桌面 Relation 图标启动本机服务后再试。"
        />
      </div>
    )
  }

  if (loading) {
    return (
      <div className="surface-plain flex items-center gap-3 rounded-lg px-5 py-5 text-[13px] text-ink-muted">
        <span className="size-4 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
        正在读取联系人…
      </div>
    )
  }

  if (!contact) {
    return (
      <div className="flex flex-col gap-5">
        <Link
          to={routes.contacts}
          className="inline-flex items-center gap-1 text-[13px] font-medium text-ink-muted hover:text-ink"
        >
          <Icon name="chevronRight" size={14} className="rotate-180" />
          返回联系人
        </Link>
        <PageHeader
          eyebrow="联系人"
          title="没有找到这个联系人"
          description={error ?? '该联系人可能已被删除，或尚未导入。'}
          actions={
            <Link to={routes.contacts} className={linkButtonClass('secondary', 'sm')}>
              打开联系人目录
            </Link>
          }
        />
      </div>
    )
  }

  const isGroup = contact.kind === 'group'
  const preservePlatform = () => {
    if (contact.source === 'wechat' || contact.source === 'qq')
      usePlatformStore.getState().setPlatform(contact.source)
  }

  return (
    <>
      <div className="flex flex-col gap-2">
        <Link
          to={routes.contacts}
          onClick={preservePlatform}
          className="inline-flex w-fit items-center gap-1 text-[13px] font-medium text-ink-muted hover:text-ink"
        >
          <Icon name="chevronRight" size={14} className="rotate-180" />
          返回联系人
        </Link>

        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
          <div className="flex min-w-0 items-center gap-3">
            <ContactAvatar
              name={contact.displayName}
              avatarUrl={contact.avatarUrl}
              platform={contact.source}
              size="md"
              isGroup={isGroup}
              showPlatformBadge
            />
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[22px] leading-tight font-semibold tracking-tight text-ink sm:text-[26px]">
                  {contact.displayName}
                </h1>
                <Badge tone="outline">
                  {contact.source === 'qq'
                    ? 'QQ'
                    : contact.source === 'wechat'
                      ? '微信'
                      : contact.source}
                </Badge>
                <Badge tone={isGroup ? 'sage' : 'mist'}>
                  {contact.needsReview ? '会话归属待核对' : isGroup ? '群聊' : '单聊'}
                </Badge>
                {status ? (
                  <Badge tone={status.tone} dot>
                    {status.label}
                  </Badge>
                ) : null}
              </div>
              {contact.remark && <p className="text-sm text-ink-muted">{contact.remark}</p>}
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            {contact.messageCount === 0 ? (
              <Link
                to={routes.import}
                onClick={preservePlatform}
                className={linkButtonClass('secondary', 'md')}
              >
                先导入聊天记录
              </Link>
            ) : (
              <Button
                variant="primary"
                size="md"
                leadingIcon="analysis"
                disabled={contact.needsReview}
                onClick={() => setReportDialogOpen(true)}
              >
                生成关系报告
              </Button>
            )}
            <details className="relative z-30">
              <summary className="cursor-pointer list-none rounded-md border border-line bg-surface px-3 py-2 text-sm text-ink-soft hover:bg-surface-muted">
                更多操作
              </summary>
              <div className="absolute right-0 mt-1 flex min-w-32 flex-col rounded-md border border-line bg-surface p-1.5 shadow-raised">
                <Button
                  variant="ghost"
                  size="sm"
                  leadingIcon="download"
                  onClick={() => setExportOpen(true)}
                >
                  导出对话
                </Button>
                <Link
                  className={linkButtonClass('ghost', 'sm')}
                  onClick={preservePlatform}
                  to={`${routes.advisor}?contactId=${encodeURIComponent(contact.id)}`}
                >
                  沟通顾问
                </Link>
                <Button
                  variant="ghost"
                  size="sm"
                  leadingIcon="trash"
                  onClick={() => {
                    setDeleteContactError(null)
                    setDeleteContactOpen(true)
                  }}
                >
                  删除联系人
                </Button>
              </div>
            </details>
          </div>
        </div>
      </div>

      <Tabs
        items={tabItems}
        value={tab}
        onChange={setTab}
        label="联系人详情分区"
        idPrefix="contact-detail"
      />

      {tab === 'overview' ? (
        <div {...tabPanelProps('contact-detail', 'overview')} className="flex flex-col gap-5">
          <Suspense
            fallback={
              <p role="status" className="text-sm text-ink-muted">
                正在加载人物画像…
              </p>
            }
          >
            <ContactPortrait
              contact={contact}
              reports={reports}
              token={currentToken() ?? ''}
              onEvidence={setEvidenceIds}
              onReport={setViewingReport}
            />
          </Suspense>
          {reports[0] ? (
            <section className="flex flex-wrap items-start justify-between gap-3 border-b border-line py-2 pb-5">
              <div className="min-w-0 max-w-2xl">
                <h2 className="text-sm font-semibold text-ink">最近关系报告</h2>
                <p className="truncate text-sm text-ink-soft">{reports[0].title}</p>
                <p className="text-xs text-ink-muted">{formatTime(reports[0].createdAt)}</p>
              </div>
              <Button size="sm" variant="secondary" onClick={() => setTab('reports')}>
                历史报告
              </Button>
            </section>
          ) : null}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              label="消息总数"
              value={contact.messageCount.toLocaleString('zh-CN')}
              accent="mist"
            />
            <StatTile label="会话数量" value={contact.conversationIds.length} accent="sage" />
            <StatTile label="分析报告" value={contact.reportCount} accent="lilac" />
            <StatTile
              label="图片 / 表情"
              value={mediaStats ? `${mediaStats.images} / ${mediaStats.stickers}` : '—'}
              accent="sage"
            />
          </div>

          {mediaStats &&
          mediaStats.byStatus.missing + mediaStats.byStatus.encrypted + mediaStats.byStatus.failed >
            0 ? (
            <p className="text-[11px] leading-relaxed text-warn">
              媒体未全部可用：缺失 {mediaStats.byStatus.missing} · 加密未解码{' '}
              {mediaStats.byStatus.encrypted} · 失败 {mediaStats.byStatus.failed}。
              可在「导入」页重新选择「文本 + 图片 + 表情」提取。
            </p>
          ) : null}

          {messageCountStatusHint(contact)}
        </div>
      ) : null}

      {tab === 'todos' && (
        <div {...tabPanelProps('contact-detail', 'todos')} className="flex flex-col gap-4">
          <TodosWorkbench key={contact.id} contactId={contact.id} />
        </div>
      )}

      {tab === 'media' ? (
        <div {...tabPanelProps('contact-detail', 'media')} className="flex flex-col gap-4">
          <ContactMediaPanel token={currentToken() ?? ''} contactId={contact.id} />
        </div>
      ) : null}

      {tab === 'archive' ? (
        <div {...tabPanelProps('contact-detail', 'archive')} className="flex flex-col gap-4">
          <ArchivePanel key={contact.id} contact={contact} />
        </div>
      ) : null}

      {tab === 'timeline' ? (
        <div {...tabPanelProps('contact-detail', 'timeline')} className="flex flex-col gap-3">
          <div className="surface-plain max-h-[520px] overflow-auto rounded-lg">
            {messages.length === 0 ? (
              <p className="p-5 text-[13px] text-ink-muted">没有可展示的消息。</p>
            ) : (
              <ul className="divide-y divide-line">
                {messages.map((message) => (
                  <li key={message.id} className="flex flex-col gap-1 px-4 py-2.5">
                    <div className="flex items-center gap-2 text-[11px] text-ink-muted">
                      <span className="tabular-nums">{formatTime(message.sentAt)}</span>
                      <span>
                        {message.senderIsSelf ? '我' : (message.senderName ?? '未知发送者')}
                      </span>
                      <Badge tone={message.kind === 'text' ? 'neutral' : 'outline'}>
                        {KIND_LABEL[message.kind] ?? message.kind}
                      </Badge>
                    </div>
                    <p className="text-[13px] whitespace-pre-wrap text-ink-soft">
                      {message.kind === 'text'
                        ? message.content
                        : `[${KIND_LABEL[message.kind] ?? message.kind}] 本轮不上传媒体文件`}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {contact.messageCount > messages.length ? (
            <p className="text-[11px] text-ink-muted">
              仅展示最近 {messages.length} 条；导出对话可获取所选时间范围内的全部消息。
            </p>
          ) : null}
        </div>
      ) : null}

      {tab === 'reports' ? (
        <div {...tabPanelProps('contact-detail', 'reports')} className="flex flex-col gap-3">
          {reports.length > 0 ? (
            <ul className="surface-plain divide-y divide-line overflow-hidden rounded-lg">
              {reports.map((report) => (
                <li key={report.id} className="flex flex-col gap-1.5 px-4 py-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-ink">{report.title}</span>
                    <Badge tone="success" dot>
                      已保存
                    </Badge>
                  </div>
                  <p className="text-xs text-ink-muted">
                    {formatTime(report.createdAt)}
                    {report.modelName ? ` · ${report.modelName}` : ''}
                  </p>
                  <div className="flex flex-wrap gap-2 self-start">
                    <Button size="sm" variant="secondary" onClick={() => setViewingReport(report)}>
                      查看报告
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => {
                        setDeleteReportError(null)
                        setReportToDelete(report)
                      }}
                    >
                      删除报告
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              icon="analysis"
              title="还没有分析报告"
              description="读取该联系人已导入的全部聊天记录并自动生成报告。"
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={contact.needsReview}
                  onClick={() => setReportDialogOpen(true)}
                >
                  生成关系报告
                </Button>
              }
            />
          )}
        </div>
      ) : null}

      <Dialog
        open={viewingReport !== null}
        onClose={() => {
          setViewingReport(null)
          if (params.has('report')) {
            const next = new URLSearchParams(params)
            next.delete('report')
            setParams(next, { replace: true })
          }
        }}
        title={viewingReport?.title ?? '分析报告'}
        description={viewingReport ? `${formatTime(viewingReport.createdAt)} 保存` : undefined}
        size="lg"
      >
        {viewingReport ? (
          <CloudReportView
            ownerId={contact.id}
            conversationId={viewingReport.conversationId}
            content={viewingReport.content}
            onViewEvidence={setEvidenceIds}
            history={reports.filter((item) => item.id !== viewingReport.id)}
            // 身份区头像只取该联系人自身地址，不做同名或跨平台匹配。
            identity={
              contact
                ? {
                    name: contact.displayName,
                    avatarUrl: contact.avatarUrl,
                    platform: contact.source,
                    isGroup: contact.kind === 'group',
                  }
                : null
            }
          />
        ) : null}
      </Dialog>

      <EvidenceDialog
        open={evidenceIds.length > 0}
        ids={evidenceIds}
        contact={contact}
        conversationId={viewingReport?.conversationId}
        onClose={() => setEvidenceIds([])}
      />

      <Dialog
        open={exportOpen}
        onClose={() => {
          if (!exporting) setExportOpen(false)
        }}
        title="导出对话到本地"
        description="导出当前联系人或群聊已保存的消息。时间范围留空时导出全部已保存消息。"
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setExportOpen(false)}
              disabled={exporting}
            >
              取消
            </Button>
            <Button
              size="sm"
              leadingIcon="download"
              disabled={exporting}
              onClick={() => void handleExport()}
            >
              {exporting ? '正在导出…' : '选择位置并导出'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <Select
            label="文件格式"
            value={exportFormat}
            onChange={(event) => setExportFormat(event.target.value as ExportFormat)}
          >
            <option value="txt">TXT · 纯文本（含媒体占位符）</option>
            <option value="json">JSON · 结构化数据与媒体引用</option>
            <option value="jsonl">JSONL · 逐条结构化记录</option>
            <option value="markdown">Markdown · 便于整理</option>
            <option value="html">HTML · 离线查看图片与表情</option>
            <option value="csv">CSV · Excel 查看</option>
            <option value="zip">ZIP · 聊天记录 + 原始媒体文件</option>
          </Select>
          <Input
            type="datetime-local"
            label="开始时间（可选）"
            value={exportStart}
            onChange={(event) => setExportStart(event.target.value)}
          />
          <Input
            type="datetime-local"
            label="结束时间（可选）"
            value={exportEnd}
            onChange={(event) => setExportEnd(event.target.value)}
          />
          {contact.messageCount === 0 ? (
            <p className="text-[12px] text-warn">该联系人还没有导入消息，无法导出。</p>
          ) : null}
          {exportError ? (
            <p role="alert" className="flex items-center gap-1 text-xs text-danger">
              <Icon name="alert" size={13} />
              {exportError}
            </p>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={deleteContactOpen}
        onClose={() => {
          if (!deletingContact) {
            setDeleteContactOpen(false)
            setDeleteContactError(null)
          }
        }}
        title="删除联系人及关联数据"
        description="此操作不可撤销，且会一并删除该联系人的聊天记录、报告、分析进度与待办。"
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setDeleteContactOpen(false)}
              disabled={deletingContact}
            >
              取消
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => void handleDeleteContact()}
              disabled={deletingContact}
            >
              {deletingContact ? '正在删除…' : '确认删除'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="rounded-md border border-danger/25 bg-danger-soft/50 px-3 py-2 text-[11px] leading-relaxed text-ink-soft">
            将删除「{contact.displayName}
            」的会话与聊天记录、关系报告、分析进度、关系档案、表达风格、顾问记录、反馈与待办。
            删除后无法恢复，建议先导出加密备份；不会影响其他联系人、其他平台数据或本机 API Key。
          </div>
          {deleteContactError ? (
            <p role="alert" className="flex items-center gap-1 text-xs text-danger">
              <Icon name="alert" size={13} />
              {deleteContactError}
            </p>
          ) : null}
        </div>
      </Dialog>

      <Dialog
        open={reportToDelete !== null}
        onClose={() => {
          if (!deletingReport) {
            setReportToDelete(null)
            setDeleteReportError(null)
          }
        }}
        title="删除这份报告"
        description="只删除这一份报告，不会删除联系人、聊天记录或其他报告。"
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setReportToDelete(null)}
              disabled={deletingReport}
            >
              取消
            </Button>
            <Button
              variant="danger"
              size="sm"
              onClick={() => void handleDeleteReport()}
              disabled={deletingReport}
            >
              {deletingReport ? '正在删除…' : '确认删除'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="rounded-md border border-danger/25 bg-danger-soft/50 px-3 py-2 text-[11px] leading-relaxed text-ink-soft">
            报告「{reportToDelete?.title ?? ''}
            」删除后无法恢复；引用它的归档阶段会清除报告关联与派生内容，聊天记录仍保留。
          </div>
          {deleteReportError ? (
            <p role="alert" className="flex items-center gap-1 text-xs text-danger">
              <Icon name="alert" size={13} />
              {deleteReportError}
            </p>
          ) : null}
        </div>
      </Dialog>

      <ContactReportDialog
        open={reportDialogOpen && !contact.needsReview}
        contact={contact}
        initialRange={
          params.get('analyze') === '1'
            ? {
                conversationId: params.get('conversation') ?? undefined,
                start: params.get('start') ?? undefined,
                end: params.get('end') ?? undefined,
              }
            : undefined
        }
        onClose={() => {
          setReportDialogOpen(false)
          if (params.has('analyze')) {
            const next = new URLSearchParams(params)
            for (const key of ['analyze', 'conversation', 'start', 'end']) next.delete(key)
            setParams(next, { replace: true })
          }
        }}
        onCompleted={() => {
          void load()
        }}
      />
    </>
  )
}

function messageCountStatusHint(contact: CloudContactOverview) {
  if (contact.messageCount === 0) {
    return (
      <Card tone="muted" className="flex items-start gap-2 p-3.5">
        <Icon name="info" size={15} className="mt-0.5 text-ink-muted" />
        <p className="text-[12px] leading-relaxed text-ink-soft">
          该联系人已建立档案，但还没有导入聊天记录；导入后即可查看与分析。
        </p>
      </Card>
    )
  }
  if (contact.messageCount < 10) {
    return (
      <Card tone="muted" className="flex items-start gap-2 p-3.5">
        <Icon name="alert" size={15} className="mt-0.5 text-warn" />
        <p className="text-[12px] leading-relaxed text-ink-soft">
          当前消息量较少，分析结论可能不稳定；建议导入更多聊天记录。
        </p>
      </Card>
    )
  }
  return null
}
