import { streamZip } from './zip'
import { chooseNativeExport, writeNativeExport } from './native-save'
import { renderReportHtml } from './report-html'
import { renderReportPdf, type ReportPdfOptions } from './report-pdf'
import {
  prepareReportExport,
  type ExportableReport,
  type PreparedReportExport,
  type ReportExportFormat,
  type ReportExportOptions,
} from './report-export-model'
import type { CloudContactOverview } from '@/features/import/cloud'

export interface ReportExportTarget {
  contact: CloudContactOverview
  reports: ExportableReport[]
}

export interface ReportExportJob {
  token: string
  targets: ReportExportTarget[]
  format: ReportExportFormat
  options: ReportExportOptions
  signal?: AbortSignal
  onProgress?: (done: number, total: number, stage: string) => void
  pdf?: ReportPdfOptions
}

function safeName(value: string): string {
  return [...value]
    .map((char) => (char.charCodeAt(0) < 32 || /[\\/:*?"<>|]/.test(char) ? '_' : char))
    .slice(0, 48)
    .join('')
    .replace(/[. ]+$/, '')
}

async function renderPrepared(
  prepared: PreparedReportExport,
  format: ReportExportFormat,
  pdf?: ReportPdfOptions,
): Promise<{ bytes: Uint8Array; extension: string }> {
  if (format === 'html') {
    const html = renderReportHtml(prepared)
    return { bytes: new TextEncoder().encode(html), extension: 'html' }
  }
  return { bytes: await renderReportPdf(prepared, pdf), extension: 'pdf' }
}

export async function previewReportHtml(job: Omit<ReportExportJob, 'format'>): Promise<string> {
  const first = job.targets.find((target) => target.reports.some((report) => report.content))
  if (!first) throw new Error('请先选择要预览的报告')
  const prepared = await prepareReportExport({
    token: job.token,
    contact: first.contact,
    reports: first.reports,
    options: job.options,
  })
  return renderReportHtml(prepared)
}

function suggestedExportName(job: ReportExportJob, multi: boolean): string {
  if (multi) return 'Relation-关系报告.zip'
  const first = job.targets.find((target) => target.reports.some((report) => report.content))
  const display = job.options.anonymous ? '匿名联系人' : (first?.contact.displayName ?? '关系报告')
  return `${safeName(`${display} · 关系报告`) || '关系报告'}.${job.format}`
}

export async function exportReports(job: ReportExportJob) {
  const activeTargets = job.targets.filter((target) =>
    target.reports.some((report) => report.content),
  )
  const total = activeTargets.reduce(
    (sum, target) => sum + target.reports.filter((item) => item.content).length,
    0,
  )
  if (!total) throw new Error('没有可导出的报告')
  const multi = activeTargets.length > 1
  const chosen = await chooseNativeExport(job.token, job.signal)
  const files: Array<{ name: string; bytes: Uint8Array }> = []
  let done = 0
  for (const target of activeTargets) {
    job.signal?.throwIfAborted()
    const selected = target.reports.filter((report) => report.content)
    job.onProgress?.(done, total, `整理 ${target.contact.displayName}`)
    const prepared = await prepareReportExport({
      token: job.token,
      contact: target.contact,
      reports: selected,
      options: job.options,
    })
    const rendered = await renderPrepared(prepared, job.format, job.pdf)
    const base = safeName(prepared.fileTitle) || '关系报告'
    files.push({
      name: `${base}.${rendered.extension}`,
      bytes: rendered.bytes,
    })
    done += selected.length
    job.onProgress?.(done, total, '生成文件')
  }
  if (!files.length) throw new Error('没有可导出的报告')
  const fileName = multi ? suggestedExportName(job, true) : files[0]!.name
  const saved = await writeNativeExport({
    token: job.token,
    grantId: chosen.grantId,
    fileName,
    signal: job.signal,
    produce: async (write) => {
      if (multi) {
        const zip = streamZip(write)
        for (const file of files) {
          await zip.entry(file.name, async (append) => {
            await append(file.bytes)
          })
        }
        await zip.finish()
      } else await write(files[0]!.bytes)
      job.signal?.throwIfAborted()
    },
  })
  return {
    count: total,
    fileName: saved.fileName,
    directory: saved.directory,
    openFile: saved.openFile,
    openFolder: saved.openFolder,
  }
}
