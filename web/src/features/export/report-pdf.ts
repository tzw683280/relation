import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, rgb, type PDFFont, type PDFImage, type PDFPage, type RGB } from 'pdf-lib'
import { relationRadarAxes } from '@/features/analysis/cloud-analysis'
import type { PreparedReport, PreparedReportExport } from './report-export-model'

const PAGE_WIDTH = 595.28
const PAGE_HEIGHT = 841.89
const MARGIN_X = 52
const MARGIN_TOP = 58
const MARGIN_BOTTOM = 52
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2

const INK = rgb(0.145, 0.173, 0.188)
const MUTED = rgb(0.314, 0.361, 0.384)
const LINE = rgb(0.871, 0.89, 0.882)
const ACCENT = rgb(0.251, 0.404, 0.455)
const PAPER = rgb(0.996, 0.992, 0.976)

export interface ReportPdfOptions {
  fontBytes?: Uint8Array
}

let cachedFont: Uint8Array | null = null

async function loadFontBytes(explicit?: Uint8Array): Promise<Uint8Array> {
  if (explicit?.byteLength) return explicit
  if (cachedFont) return cachedFont
  const response = await fetch('/fonts/NotoSansSC-Regular.otf')
  if (!response.ok) throw new Error('无法读取报告字体，请确认本机文件完整')
  cachedFont = new Uint8Array(await response.arrayBuffer())
  return cachedFont
}

function wrapText(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.replace(/\r/g, '').split('\n')) {
    if (!paragraph) {
      lines.push('')
      continue
    }
    let current = ''
    for (const char of paragraph) {
      const next = current + char
      if (current && font.widthOfTextAtSize(next, size) > width) {
        lines.push(current)
        current = char
      } else current = next
    }
    if (current) lines.push(current)
  }
  return lines.length ? lines : ['']
}

class PdfWriter {
  private page: PDFPage
  private y: number
  private pageIndex = 0
  private readonly pdf: PDFDocument
  private readonly font: PDFFont
  private readonly title: string

  constructor(pdf: PDFDocument, font: PDFFont, title: string) {
    this.pdf = pdf
    this.font = font
    this.title = title
    this.page = this.pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT])
    this.pageIndex = 1
    this.y = PAGE_HEIGHT - MARGIN_TOP
    this.paintChrome()
  }

  private paintChrome() {
    this.page.drawRectangle({
      x: 0,
      y: 0,
      width: PAGE_WIDTH,
      height: PAGE_HEIGHT,
      color: PAPER,
    })
    this.page.drawText('RELATION  ·  关系报告', {
      x: MARGIN_X,
      y: PAGE_HEIGHT - 34,
      size: 9,
      font: this.font,
      color: MUTED,
    })
    this.page.drawLine({
      start: { x: MARGIN_X, y: PAGE_HEIGHT - 42 },
      end: { x: PAGE_WIDTH - MARGIN_X, y: PAGE_HEIGHT - 42 },
      thickness: 0.6,
      color: LINE,
    })
    const footer = `${this.title}    ${this.pageIndex}`
    this.page.drawText(footer, {
      x: MARGIN_X,
      y: 28,
      size: 9,
      font: this.font,
      color: MUTED,
    })
  }

  private ensure(height: number) {
    if (this.y - height >= MARGIN_BOTTOM) return
    this.page = this.pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT])
    this.pageIndex += 1
    this.y = PAGE_HEIGHT - MARGIN_TOP
    this.paintChrome()
  }

  gap(size = 10) {
    this.y -= size
  }

  heading(text: string, size = 16) {
    const lines = wrapText(text, this.font, size, CONTENT_WIDTH)
    this.ensure(lines.length * (size + 6) + 18)
    this.gap(8)
    for (const line of lines) {
      this.page.drawText(line, {
        x: MARGIN_X,
        y: this.y - size,
        size,
        font: this.font,
        color: INK,
      })
      this.y -= size + 6
    }
    this.page.drawLine({
      start: { x: MARGIN_X, y: this.y },
      end: { x: MARGIN_X + 36, y: this.y },
      thickness: 1.4,
      color: ACCENT,
    })
    this.y -= 12
  }

  subheading(text: string) {
    const lines = wrapText(text, this.font, 12, CONTENT_WIDTH)
    this.ensure(lines.length * 18 + 10)
    this.gap(6)
    for (const line of lines) {
      this.page.drawText(line, {
        x: MARGIN_X,
        y: this.y - 12,
        size: 12,
        font: this.font,
        color: ACCENT,
      })
      this.y -= 18
    }
  }

  paragraph(text: string, options?: { size?: number; color?: RGB; indent?: number }) {
    const size = options?.size ?? 10.5
    const indent = options?.indent ?? 0
    const lines = wrapText(text, this.font, size, CONTENT_WIDTH - indent)
    const lineHeight = size + 5
    for (const line of lines) {
      this.ensure(lineHeight)
      if (line)
        this.page.drawText(line, {
          x: MARGIN_X + indent,
          y: this.y - size,
          size,
          font: this.font,
          color: options?.color ?? INK,
        })
      this.y -= lineHeight
    }
    this.gap(4)
  }

  keepTogether(height: number, draw: () => void) {
    this.ensure(height)
    draw()
  }

  drawAvatar(image: PDFImage, x: number, y: number, size: number) {
    this.page.drawImage(image, { x, y, width: size, height: size })
  }

  get cursor() {
    return this.y
  }

  set cursor(value: number) {
    this.y = value
  }

  get currentPage() {
    return this.page
  }

  get typeface() {
    return this.font
  }
}

function dataUrlBytes(dataUrl: string): { bytes: Uint8Array; kind: 'png' | 'jpg' } | null {
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl)
  if (!match?.[1] || !match[2]) return null
  const binary = atob(match[2])
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return { bytes, kind: match[1].toLowerCase() === 'png' ? 'png' : 'jpg' }
}

async function rasterizeAvatar(dataUrl: string): Promise<string | null> {
  if (typeof document === 'undefined')
    return dataUrl.startsWith('data:image/png') || dataUrl.startsWith('data:image/jpeg')
      ? dataUrl
      : null
  if (/^data:image\/(?:png|jpeg);/i.test(dataUrl)) return dataUrl
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const node = new Image()
      node.onload = () => resolve(node)
      node.onerror = () => reject(new Error('avatar'))
      node.src = dataUrl
    })
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth || 128
    canvas.height = image.naturalHeight || 128
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(image, 0, 0)
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}

async function embedAvatar(pdf: PDFDocument, dataUrl: string | null): Promise<PDFImage | null> {
  if (!dataUrl) return null
  const pngOrJpg = await rasterizeAvatar(dataUrl)
  if (!pngOrJpg) return null
  const parsed = dataUrlBytes(pngOrJpg)
  if (!parsed) return null
  try {
    return parsed.kind === 'png'
      ? await pdf.embedPng(parsed.bytes)
      : await pdf.embedJpg(parsed.bytes)
  } catch {
    return null
  }
}

function drawRadar(writer: PdfWriter, report: PreparedReport) {
  const scores = relationRadarAxes.map(
    (axis) => report.radar.find((item) => item.key === axis.key)?.score ?? null,
  )
  if (scores.every((score) => score == null)) return
  const height = 250
  writer.keepTogether(height + 8, () => {
    const page = writer.currentPage
    const cx = PAGE_WIDTH / 2
    const top = writer.cursor
    const cy = top - 128
    const radius = 86
    const count = scores.length
    const point = (index: number, ratio: number) => {
      const angle = ((-90 + (index * 360) / count) * Math.PI) / 180
      return { x: cx + Math.cos(angle) * radius * ratio, y: cy + Math.sin(angle) * radius * ratio }
    }
    for (const ratio of [0.25, 0.5, 0.75, 1]) {
      for (let index = 0; index < count; index += 1) {
        const a = point(index, ratio)
        const b = point((index + 1) % count, ratio)
        page.drawLine({ start: a, end: b, thickness: 0.6, color: LINE })
      }
    }
    for (let index = 0; index < count; index += 1) {
      page.drawLine({ start: { x: cx, y: cy }, end: point(index, 1), thickness: 0.6, color: LINE })
    }
    const usable = scores
      .map((score, index) => ({ score, index }))
      .filter((item) => item.score != null)
    if (usable.length >= 3) {
      for (let i = 0; i < usable.length; i += 1) {
        const current = usable[i]!
        const next = usable[(i + 1) % usable.length]!
        const a = point(current.index, Math.max(0, Math.min(100, current.score ?? 0)) / 100)
        const b = point(next.index, Math.max(0, Math.min(100, next.score ?? 0)) / 100)
        page.drawLine({ start: a, end: b, thickness: 1.4, color: ACCENT })
      }
    }
    for (const item of usable) {
      const p = point(item.index, Math.max(0, Math.min(100, item.score ?? 0)) / 100)
      page.drawCircle({ x: p.x, y: p.y, size: 2.4, color: ACCENT })
    }
    relationRadarAxes.forEach((axis, index) => {
      const p = point(index, 1.22)
      const score = scores[index]
      const label = `${axis.shortLabel} ${score == null ? '—' : score}`
      page.drawText(label, {
        x: p.x - 18,
        y: p.y - 4,
        size: 9,
        font: writer.typeface,
        color: MUTED,
      })
    })
    writer.cursor = top - height
  })
}

function writeReport(writer: PdfWriter, report: PreparedReport) {
  writer.heading(report.title, 15)
  const meta = [
    report.kindLabel,
    report.createdAt ? `生成于 ${report.createdAt}` : '',
    report.rangeLabel ? `分析范围 ${report.rangeLabel}` : '',
    report.messageCount ? `${report.messageCount} 条消息` : '',
  ]
    .filter(Boolean)
    .join('  ·  ')
  if (meta) writer.paragraph(meta, { size: 9.5, color: MUTED })
  if (report.headline || report.overview || report.highlights || report.changeSummary) {
    writer.subheading('关系概览')
    if (report.headline) writer.paragraph(report.headline, { size: 12 })
    if (report.overview) writer.paragraph(report.overview)
    if (report.highlights) writer.paragraph(report.highlights)
    if (report.changeSummary) writer.paragraph(report.changeSummary)
  }
  if (report.radar.some((item) => item.score != null)) {
    writer.subheading('六维关系雷达')
    drawRadar(writer, report)
    for (const axis of relationRadarAxes) {
      const found = report.radar.find((item) => item.key === axis.key)
      if (!found) continue
      const score = found.score == null ? '证据不足' : String(found.score)
      writer.paragraph(`${axis.label}  ${score}${found.reason ? `  ·  ${found.reason}` : ''}`, {
        size: 9.5,
        color: MUTED,
      })
    }
  }
  if (report.timeline.length) {
    writer.subheading('关系发展时间线')
    for (const item of report.timeline) {
      writer.paragraph(
        `${item.important ? '转折  ·  ' : ''}${item.timeLabel ? `${item.timeLabel}  ·  ` : ''}${item.title}`,
      )
      if (item.summary) writer.paragraph(item.summary, { size: 10, color: MUTED, indent: 12 })
    }
  }
  if (report.portraits.length) {
    writer.subheading('人物画像与沟通风格')
    for (const portrait of report.portraits) {
      writer.paragraph(portrait.title, { size: 11, color: ACCENT })
      for (const line of portrait.lines) writer.paragraph(line)
    }
  }
  if (report.narrative) {
    writer.subheading('完整深度分析')
    writer.paragraph(report.narrative)
  }
  if (report.sections.length) {
    writer.subheading('分项分析')
    for (const section of report.sections) {
      writer.paragraph(section.title, { size: 11, color: ACCENT })
      for (const claim of section.claims) {
        writer.paragraph(claim.conclusion)
        if (claim.note) writer.paragraph(claim.note, { size: 10, color: MUTED, indent: 12 })
      }
    }
  }
  if (report.quotes.length) {
    writer.subheading('典型原文引用')
    for (const quote of report.quotes) {
      writer.paragraph(`${quote.sender}${quote.timeLabel ? `  ·  ${quote.timeLabel}` : ''}`, {
        size: 9.5,
        color: MUTED,
      })
      writer.paragraph(quote.text, { indent: 10 })
    }
  }
  if (report.strengths || report.problems || report.advice) {
    writer.subheading('沟通建议')
    if (report.strengths) writer.paragraph(report.strengths)
    if (report.problems) writer.paragraph(report.problems)
    if (report.advice) writer.paragraph(report.advice)
  }
  if (report.comparison.length) {
    writer.subheading('历史阶段变化对比')
    for (const item of report.comparison) {
      writer.paragraph(
        `${item.label}：${item.before ? `${item.before}  →  ` : ''}${item.after || '—'}`,
      )
    }
  }
  if (report.limitations.length) {
    writer.subheading('范围与局限')
    for (const item of report.limitations) writer.paragraph(item, { size: 10, color: MUTED })
  }
}

export async function renderReportPdf(
  prepared: PreparedReportExport,
  options: ReportPdfOptions = {},
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  const font = await pdf.embedFont(await loadFontBytes(options.fontBytes), { subset: true })
  pdf.setTitle(prepared.fileTitle)
  pdf.setAuthor('Relation')
  pdf.setSubject('关系报告')
  const writer = new PdfWriter(pdf, font, prepared.fileTitle)
  const avatar = await embedAvatar(pdf, prepared.contact.avatarDataUrl)
  writer.heading(prepared.contact.name, 20)
  const identity = [
    prepared.contact.remark ? `备注 ${prepared.contact.remark}` : '',
    prepared.contact.platformLabel,
    prepared.contact.isGroup ? '群聊' : '单聊',
    prepared.generatedAt ? `导出 ${prepared.generatedAt}` : '',
  ]
    .filter(Boolean)
    .join('  ·  ')
  if (avatar) {
    writer.keepTogether(84, () => {
      writer.drawAvatar(avatar, MARGIN_X, writer.cursor - 72, 64)
      writer.cursor -= 8
    })
    if (identity) {
      writer.paragraph(identity, { size: 10, color: MUTED, indent: 76 })
      writer.gap(48)
    } else writer.gap(64)
  } else if (identity) writer.paragraph(identity, { size: 10, color: MUTED })
  for (const report of prepared.reports) writeReport(writer, report)
  return pdf.save()
}
