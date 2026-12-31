import { useEffect, useMemo, useState } from 'react'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { Button } from '@/components/ui/Button'
import { Input, Select } from '@/components/ui/Input'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { requireToken } from '@/features/auth/store'
import { usePlatformStore } from '@/store/usePlatformStore'
import { beginTask } from '@/features/tasks/tasks'
import { exportReports, previewReportHtml } from './report-export'
import {
  listExportableReports,
  reportKindLabel,
  type ExportableReport,
  type ReportExportFormat,
  type ReportExportKind,
  type ReportExportOptions,
} from './report-export-model'

const KINDS: ReportExportKind[] = ['history', 'stage', 'integrated']

export function ReportExportPanel({ contactId }: { contactId: string | null }) {
  const current = usePlatformStore((s) => s.platform)
  const [source, setSource] = useState<string>(current)
  const [all, setAll] = useState<CloudContactOverview[]>([])
  const [contactIds, setContactIds] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<ReportExportKind | 'all'>('all')
  const [reportsByContact, setReportsByContact] = useState<Record<string, ExportableReport[]>>({})
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [format, setFormat] = useState<ReportExportFormat>('html')
  const [options, setOptions] = useState<ReportExportOptions>({
    anonymous: false,
    includeAvatar: true,
    includeQuotes: true,
  })
  const [preview, setPreview] = useState('')
  const [error, setError] = useState('')
  const [result, setResult] = useState('')
  const [saved, setSaved] = useState<{
    openFile: () => Promise<void>
    openFolder: () => Promise<void>
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const previewUrl = useMemo(
    () => (preview ? URL.createObjectURL(new Blob([preview], { type: 'text/html' })) : ''),
    [preview],
  )

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => listContactOverview(requireToken()))
      .then((rows) => {
        if (!live) return
        setAll(rows)
        const target = rows.find((item) => item.id === contactId)
        setSource(target?.source ?? current)
        setContactIds(target ? [target.id] : [])
      })
      .catch(() => {
        if (live) setError('无法读取本机联系人，请重试')
      })
    return () => {
      live = false
    }
  }, [contactId, current])

  useEffect(() => {
    let live = true
    async function load() {
      const next: Record<string, ExportableReport[]> = {}
      for (const id of contactIds) {
        const data = await listExportableReports(requireToken(), id)
        next[id] = data.reports
      }
      if (!live) return
      setReportsByContact(next)
      setSelected((currentSelected) => {
        const merged: Record<string, string[]> = {}
        for (const id of contactIds) {
          const available = (next[id] ?? []).filter((item) => item.content).map((item) => item.id)
          const kept = (currentSelected[id] ?? []).filter((item) => available.includes(item))
          merged[id] = kept.length ? kept : available
        }
        return merged
      })
    }
    if (!contactIds.length) return
    void load().catch(() => {
      if (live) setError('无法读取已保存报告')
    })
    return () => {
      live = false
    }
  }, [contactIds])

  const shown = all.filter(
    (contact) =>
      contact.source === source &&
      [contact.displayName, contact.remark]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  const contacts = all.filter(
    (contact) => contact.source === source && contactIds.includes(contact.id),
  )
  const visibleReports = contacts.flatMap((contact) =>
    (reportsByContact[contact.id] ?? [])
      .filter((report) => kind === 'all' || report.kind === kind)
      .map((report) => ({ contact, report })),
  )
  const chosen = contacts
    .map((contact) => ({
      contact,
      reports: (reportsByContact[contact.id] ?? []).filter(
        (report) =>
          report.content &&
          (selected[contact.id] ?? []).includes(report.id) &&
          (kind === 'all' || report.kind === kind),
      ),
    }))
    .filter((item) => item.reports.length)
  const chosenCount = chosen.reduce((sum, item) => sum + item.reports.length, 0)

  function toggleContact(id: string, checked: boolean) {
    setContactIds((currentIds) =>
      checked ? [...currentIds, id] : currentIds.filter((item) => item !== id),
    )
    setPreview('')
  }

  function toggleReport(contactIdValue: string, reportId: string, checked: boolean) {
    setSelected((currentSelected) => {
      const list = currentSelected[contactIdValue] ?? []
      return {
        ...currentSelected,
        [contactIdValue]: checked ? [...list, reportId] : list.filter((id) => id !== reportId),
      }
    })
    setPreview('')
  }

  async function makePreview() {
    if (!chosen[0]) return
    setError('')
    try {
      setPreview(
        await previewReportHtml({
          token: requireToken(),
          targets: chosen,
          options,
        }),
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法生成预览')
    }
  }

  async function save() {
    if (!chosen.length || busy) return
    const controller = new AbortController()
    const task = beginTask({
      key: 'report-export',
      kind: '关系报告导出',
      stage: '选择保存位置',
      name: chosenCount + ' 份报告',
      path: '/export?tab=reports',
      stop: () => {
        task?.patch({ control: 'stopping' })
        controller.abort()
      },
    })
    if (!task) {
      setError('已有报告导出任务，请在任务中心查看。')
      return
    }
    setBusy(true)
    setError('')
    setResult('')
    setSaved(null)
    task.bind(controller.signal)
    try {
      const exported = await exportReports({
        token: requireToken(),
        targets: chosen,
        format,
        options,
        signal: controller.signal,
        onProgress: (done, total, stage) => task.patch({ stage, progress: `${done} / ${total}` }),
      })
      setResult('已保存 · ' + exported.count + ' 份 · ' + exported.fileName)
      setSaved({ openFile: exported.openFile, openFolder: exported.openFolder })
      task.finish('completed', {
        stage: '写入完成',
        detail: exported.fileName,
        openFile: exported.openFile,
        openFolder: exported.openFolder,
      })
    } catch (cause) {
      if (
        controller.signal.aborted ||
        (cause instanceof DOMException && cause.name === 'AbortError')
      ) {
        setResult('已取消导出')
        task.finish('cancelled', { stage: '已取消导出' })
      } else {
        const detail = cause instanceof Error ? cause.message : '导出失败，请重试'
        setError(detail)
        task.finish('failed', { detail }, cause)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <fieldset
      disabled={busy}
      className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]"
    >
      <section className="flex min-w-0 flex-col gap-4">
        <div
          role="group"
          aria-label="报告来源"
          className="segment-track flex gap-0.5 overflow-x-auto p-1"
        >
          <LiquidIndicator value={source} />
          {['wechat', 'qq', 'file']
            .filter((item) => item !== 'file' || all.some((contact) => contact.source === 'file'))
            .map((item) => (
              <button
                type="button"
                key={item}
                aria-pressed={source === item}
                className="h-8 rounded-full px-3.5 text-[13px] font-medium text-ink-muted aria-pressed:text-accent-hover disabled:opacity-50"
                onClick={() => {
                  setContactIds([])
                  setSource(item)
                  setQuery('')
                }}
              >
                {{ wechat: '微信', qq: 'QQ', file: '文件导入' }[item]}
              </button>
            ))}
        </div>
        <Input
          label="搜索联系人或群聊"
          leadingIcon="search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="option-group surface-plain max-h-[28vh] overflow-auto divide-y divide-line rounded-lg">
          <LiquidIndicator value={contactIds.join(',')} />
          {shown.map((contact) => (
            <label
              key={contact.id}
              className="session-row flex cursor-pointer items-center gap-3 p-3"
            >
              <input
                type="checkbox"
                checked={contactIds.includes(contact.id)}
                disabled={!!contact.needsReview}
                onChange={(event) => toggleContact(contact.id, event.target.checked)}
              />
              <ContactAvatar
                name={contact.displayName}
                avatarUrl={contact.avatarUrl}
                platform={source}
                isGroup={contact.kind === 'group'}
              />
              <span className="flex-1 truncate">{contact.displayName}</span>
              <span className="text-xs text-ink-muted">{contact.reportCount} 份报告</span>
            </label>
          ))}
          {!shown.length && (
            <p className="p-8 text-center text-sm text-ink-muted">没有匹配的联系人</p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {(['all', ...KINDS] as const).map((item) => (
            <Button
              key={item}
              size="sm"
              variant={kind === item ? 'secondary' : 'ghost'}
              onClick={() => setKind(item)}
            >
              {item === 'all' ? '全部报告' : reportKindLabel(item)}
            </Button>
          ))}
        </div>
        <div className="option-group surface-plain max-h-[32vh] overflow-auto divide-y divide-line rounded-lg">
          {visibleReports.map(({ contact, report }) => (
            <label
              key={report.id}
              className="session-row flex cursor-pointer items-center gap-3 p-3"
            >
              <input
                type="checkbox"
                aria-label={report.title}
                checked={(selected[contact.id] ?? []).includes(report.id)}
                disabled={!report.content}
                onChange={(event) => toggleReport(contact.id, report.id, event.target.checked)}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{report.title}</span>
                <span className="text-xs text-ink-muted">
                  {contact.displayName} · {reportKindLabel(report.kind)}
                  {report.content ? '' : ' · 内容无法导出'}
                </span>
              </span>
            </label>
          ))}
          {!visibleReports.length && (
            <p className="p-8 text-center text-sm text-ink-muted">
              {contacts.length ? '没有可导出的报告' : '请先选择联系人'}
            </p>
          )}
        </div>
      </section>
      <section className="surface-plain flex min-w-0 flex-col gap-4 rounded-lg p-5">
        <Select
          label="文件格式"
          value={format}
          onChange={(event) => setFormat(event.target.value as ReportExportFormat)}
        >
          <option value="html">HTML（推荐，单文件离线打开）</option>
          <option value="pdf">PDF（A4 阅读排版）</option>
        </Select>
        {(
          [
            ['anonymous', '匿名化姓名与备注'],
            ['includeAvatar', '包含头像'],
            ['includeQuotes', '包含聊天原文'],
          ] as const
        ).map(([key, label]) => (
          <label
            key={key}
            className="flex cursor-pointer items-center justify-between gap-3 text-sm"
          >
            <input
              type="checkbox"
              role="switch"
              className="order-last"
              checked={options[key]}
              disabled={key === 'includeAvatar' && options.anonymous}
              onChange={() => {
                setOptions({ ...options, [key]: !options[key] })
                setPreview('')
              }}
            />
            {label}
          </label>
        ))}
        <p className="border-t border-line pt-4 text-sm text-ink-soft">
          {chosenCount ? `已选 ${chosenCount} 份报告` : '请选择报告'}
          {chosen.length > 1 ? ' · 按联系人打包 ZIP' : ''}
        </p>
        <Button variant="secondary" disabled={!chosenCount} onClick={() => void makePreview()}>
          导出前预览
        </Button>
        <Button disabled={!chosenCount || busy} leadingIcon="download" onClick={() => void save()}>
          选择位置并导出
        </Button>
        {previewUrl ? (
          <iframe
            title="关系报告预览"
            className="h-[42vh] w-full rounded-md border border-line bg-surface"
            sandbox="allow-scripts"
            src={previewUrl}
          />
        ) : null}
        {result ? (
          <p role="status">
            {result}{' '}
            {saved ? (
              <>
                <Button variant="ghost" onClick={() => void saved.openFile()}>
                  打开文件
                </Button>
                <Button variant="ghost" onClick={() => void saved.openFolder()}>
                  打开所在文件夹
                </Button>
              </>
            ) : null}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-danger">
            {error}
          </p>
        ) : null}
      </section>
    </fieldset>
  )
}
