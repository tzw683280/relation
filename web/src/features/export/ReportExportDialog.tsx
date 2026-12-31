import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Input'
import { requireToken } from '@/features/auth/store'
import type { CloudContactOverview } from '@/features/import/cloud'
import { beginTask } from '@/features/tasks/tasks'
import { exportReports, previewReportHtml } from './report-export'
import type {
  ExportableReport,
  ReportExportFormat,
  ReportExportOptions,
} from './report-export-model'

const defaultOptions: ReportExportOptions = {
  anonymous: false,
  includeAvatar: true,
  includeQuotes: true,
}

export function ReportExportDialog({
  open,
  onClose,
  contact,
  reports,
}: {
  open: boolean
  onClose: () => void
  contact: CloudContactOverview | null
  reports: ExportableReport[]
}) {
  const [format, setFormat] = useState<ReportExportFormat>('html')
  const [options, setOptions] = useState(defaultOptions)
  const [preview, setPreview] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const previewUrl = useMemo(
    () => (preview ? URL.createObjectURL(new Blob([preview], { type: 'text/html' })) : ''),
    [preview],
  )
  const active = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  function close() {
    setPreview('')
    setError('')
    onClose()
  }

  async function makePreview() {
    if (!contact) return
    setError('')
    try {
      setPreview(
        await previewReportHtml({
          token: requireToken(),
          targets: [{ contact, reports }],
          options,
        }),
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法生成预览')
    }
  }

  async function save() {
    if (!contact || active.current) return
    const controller = new AbortController()
    const task = beginTask({
      key: 'report-export',
      kind: '关系报告导出',
      stage: '选择保存位置',
      name: reports.length + ' 份报告',
      path: '/export?tab=reports',
      contactId: contact.id,
      stop: () => {
        task?.patch({ control: 'stopping' })
        controller.abort()
      },
    })
    if (!task) {
      setError('已有报告导出任务，请在任务中心查看。')
      return
    }
    active.current = controller
    setBusy(true)
    setError('')
    task.bind(controller.signal)
    try {
      const result = await exportReports({
        token: requireToken(),
        targets: [{ contact, reports }],
        format,
        options,
        signal: controller.signal,
        onProgress: (done, total, stage) => task.patch({ stage, progress: `${done} / ${total}` }),
      })
      task.finish('completed', {
        stage: '写入完成',
        detail: result.fileName,
        openFile: result.openFile,
        openFolder: result.openFolder,
      })
      close()
    } catch (cause) {
      if (
        controller.signal.aborted ||
        (cause instanceof DOMException && cause.name === 'AbortError')
      ) {
        task.finish('cancelled', { stage: '已取消导出' })
      } else {
        const detail = cause instanceof Error ? cause.message : '导出失败，请重试'
        setError(detail)
        task.finish('failed', { detail }, cause)
      }
    } finally {
      active.current = null
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="导出关系报告"
      description="使用已保存的报告内容，不会重新分析或消耗 Token。"
      size="lg"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => void makePreview()}
            disabled={!contact || busy}
          >
            预览
          </Button>
          <Button onClick={() => void save()} disabled={!contact || !reports.length || busy}>
            选择位置并导出
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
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
              onChange={() => setOptions({ ...options, [key]: !options[key] })}
            />
            {label}
          </label>
        ))}
        {previewUrl ? (
          <iframe
            title="关系报告预览"
            className="h-[52vh] w-full rounded-md border border-line bg-surface"
            sandbox="allow-scripts"
            src={previewUrl}
          />
        ) : (
          <p className="text-sm text-ink-muted">导出前可先预览阅读效果。</p>
        )}
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  )
}
