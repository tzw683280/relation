import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'

import { AppError } from '@/lib/errors'
import { routes } from '@/constants/navigation'
import { requireToken, useAuthStore } from '@/features/auth/store'
import {
  listCloudMessages,
  listContactOverview,
  type CloudContactOverview,
  type CloudMessage,
} from '@/features/import/cloud'
import { listReports, type CloudReport } from '@/features/reports/cloud'
import { CloudReportView } from '@/features/analysis/CloudReportView'
import { ContactReportDialog } from '@/features/analysis/ContactReportDialog'
import { ArchivePanel } from '@/features/archive/ArchivePanel'
import { exportConversation, type ExportFormat } from '@/features/export/conversation-export'
import { Badge } from '@/components/ui/Badge'
import { Button, linkButtonClass } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Dialog } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'
import { Input, Select } from '@/components/ui/Input'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { StatTile } from '@/components/ui/StatTile'
import { EmptyState } from '@/components/ui/EmptyState'
import { Tabs, tabPanelProps, type TabItem } from '@/components/ui/Tabs'
import { useToast } from '@/components/ui/Toast'
import { Avatar } from '@/components/common/Avatar'
import { PageHeader } from '@/components/common/PageHeader'

type DetailTab = 'overview' | 'archive' | 'timeline' | 'reports'

const tabItems: ReadonlyArray<TabItem<DetailTab>> = [
  { value: 'overview', label: '概览' },
  { value: 'archive', label: '关系档案' },
  { value: 'timeline', label: '聊天记录' },
  { value: 'reports', label: '分析报告' },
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

function statusOf(contact: CloudContactOverview): { label: string; tone: 'success' | 'accent' | 'warn' | 'neutral' } {
  if (contact.reportCount > 0) return { label: '已分析', tone: 'success' }
  if (contact.messageCount === 0) return { label: '已导入', tone: 'neutral' }
  if (contact.messageCount < 10) return { label: '数据不足', tone: 'warn' }
  return { label: '待分析', tone: 'accent' }
}

export function ContactDetailPage() {
  const { contactId } = useParams<{ contactId: string }>()
  const authenticated = useAuthStore((state) => state.status === 'authenticated')
  const toast = useToast()
  const [tab, setTab] = useState<DetailTab>('overview')
  const [contact, setContact] = useState<CloudContactOverview | null>(null)
  const [messages, setMessages] = useState<CloudMessage[]>([])
  const [reports, setReports] = useState<CloudReport[]>([])
  const [viewingReport, setViewingReport] = useState<CloudReport | null>(null)
  const [reportDialogOpen, setReportDialogOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [exportOpen, setExportOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<ExportFormat>('txt')
  const [exportStart, setExportStart] = useState('')
  const [exportEnd, setExportEnd] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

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
        listReports(token),
      ])
      const found = overview.find((item) => item.id === contactId) ?? null
      setContact(found)
      setReports(reportItems.filter((report) => report.contactId === contactId))
      if (found && found.conversationIds[0]) {
        const page = await listCloudMessages(token, {
          conversationId: found.conversationIds[0],
          limit: 200,
        })
        setMessages(page.items)
      } else {
        setMessages([])
      }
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

  const preview = useMemo(() => messages.slice(-8), [messages])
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

  if (!authenticated) {
    return (
      <div className="flex flex-col gap-5">
        <PageHeader eyebrow="联系人" title="无法读取联系人" description="数据保存在本机 Relation 服务中。" />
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
      <Card className="flex items-center gap-3 p-5 text-[13px] text-ink-muted">
        <span className="size-4 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
        正在读取联系人…
      </Card>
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

  return (
    <>
      <div className="flex flex-col gap-4">
        <Link
          to={routes.contacts}
          className="inline-flex w-fit items-center gap-1 text-[13px] font-medium text-ink-muted hover:text-ink"
        >
          <Icon name="chevronRight" size={14} className="rotate-180" />
          返回联系人
        </Link>

        <div className="aurora-wash relative flex flex-wrap items-start justify-between gap-4 rounded-xl border border-line px-4 py-4">
          <div className="flex min-w-0 items-start gap-4">
            <Avatar
              name={contact.displayName}
              src={contact.avatarUrl}
              size="xl"
              shape={isGroup ? 'square' : 'circle'}
              isGroup={isGroup}
            />
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="font-serif text-[26px] leading-tight text-ink">{contact.displayName}</h1>
                <Badge tone={isGroup ? 'sage' : 'mist'}>{isGroup ? '群聊' : '单聊'}</Badge>
                {status ? (
                  <Badge tone={status.tone} dot>
                    {status.label}
                  </Badge>
                ) : null}
              </div>
              <p className="text-sm text-ink-muted">
                {contact.remark ? `备注：${contact.remark} · ` : ''}
                最近消息：{formatTime(contact.lastMessageAt)}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="md" leadingIcon="download" onClick={() => setExportOpen(true)}>
              导出对话
            </Button>
            {contact.messageCount === 0 ? (
              <Link to={routes.import} className={linkButtonClass('secondary', 'md')}>
                先导入聊天记录
              </Link>
            ) : (
              <Button
                variant="primary"
                size="md"
                leadingIcon="analysis"
                onClick={() => setReportDialogOpen(true)}
              >
                生成关系报告
              </Button>
            )}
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
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              label="消息总数"
              value={contact.messageCount.toLocaleString('zh-CN')}
              accent="mist"
            />
            <StatTile label="会话数量" value={contact.conversationIds.length} accent="sage" />
            <StatTile label="最近消息" value={formatTime(contact.lastMessageAt)} accent="amber" />
            <StatTile label="分析报告" value={contact.reportCount} accent="lilac" />
          </div>

          {messageCountStatusHint(contact)}

          <Card className="flex flex-col gap-3 p-5">
            <SectionHeading level={3} title="最近消息" />
            {preview.length === 0 ? (
              <p className="text-[13px] text-ink-muted">该联系人还没有导入消息。</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {preview.map((message) => (
                  <li key={message.id} className="flex flex-wrap items-start gap-x-2 gap-y-1 text-[13px]">
                    <span className="text-[11px] text-ink-muted tabular-nums sm:w-36 sm:shrink-0 sm:whitespace-nowrap">
                      {formatTime(message.sentAt)}
                    </span>
                    <span className="max-w-32 shrink-0 truncate text-ink-soft sm:w-24">
                      {message.senderIsSelf ? '我' : (message.senderName ?? '未知发送者')}
                    </span>
                    <Badge tone={message.kind === 'text' ? 'neutral' : 'outline'}>
                      {KIND_LABEL[message.kind] ?? message.kind}
                    </Badge>
                    <span className="min-w-0 flex-1 basis-full truncate text-ink-soft sm:basis-0">
                      {message.kind === 'text' ? message.content : `[${KIND_LABEL[message.kind] ?? message.kind}] 未保存媒体内容`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      ) : null}

      {tab === 'archive' ? (
        <div {...tabPanelProps('contact-detail', 'archive')} className="flex flex-col gap-4">
          <ArchivePanel key={contact.id} contact={contact} />
        </div>
      ) : null}

      {tab === 'timeline' ? (
        <div {...tabPanelProps('contact-detail', 'timeline')} className="flex flex-col gap-3">
          <Card className="max-h-[520px] overflow-auto">
            {messages.length === 0 ? (
              <p className="p-5 text-[13px] text-ink-muted">没有可展示的消息。</p>
            ) : (
              <ul className="divide-y divide-line/70">
                {messages.map((message) => (
                  <li key={message.id} className="flex flex-col gap-1 px-4 py-2.5">
                    <div className="flex items-center gap-2 text-[11px] text-ink-muted">
                      <span className="tabular-nums">{formatTime(message.sentAt)}</span>
                      <span>{message.senderIsSelf ? '我' : (message.senderName ?? '未知发送者')}</span>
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
          </Card>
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
            reports.map((report) => (
              <Card key={report.id} className="flex flex-col gap-1.5 border-l-2 border-l-lilac p-4">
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
                <Button
                  size="sm"
                  variant="secondary"
                  className="self-start"
                  onClick={() => setViewingReport(report)}
                >
                  查看报告
                </Button>
              </Card>
            ))
          ) : (
            <EmptyState
              icon="analysis"
              title="还没有分析报告"
              description="读取该联系人已导入的全部聊天记录并自动生成报告。"
              action={
                <Button size="sm" variant="secondary" onClick={() => setReportDialogOpen(true)}>
                  生成关系报告
                </Button>
              }
            />
          )}
        </div>
      ) : null}

      <Dialog
        open={viewingReport !== null}
        onClose={() => setViewingReport(null)}
        title={viewingReport?.title ?? '分析报告'}
        description={viewingReport ? `${formatTime(viewingReport.createdAt)} 保存` : undefined}
        size="lg"
      >
        {viewingReport ? <CloudReportView content={viewingReport.content} /> : null}
      </Dialog>

      <Dialog
        open={exportOpen}
        onClose={() => {
          if (!exporting) setExportOpen(false)
        }}
        title="导出对话到本地"
        description="文件只保存到你的电脑，不会上传到云端。"
        size="sm"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setExportOpen(false)} disabled={exporting}>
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
            <option value="txt">TXT · 纯文本</option>
            <option value="json">JSON · 结构化数据</option>
            <option value="markdown">Markdown · 便于整理</option>
            <option value="html">HTML · 浏览器打开</option>
            <option value="csv">CSV · Excel 查看</option>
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

      <ContactReportDialog
        open={reportDialogOpen}
        contact={contact}
        onClose={() => setReportDialogOpen(false)}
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
