import { apiRequest } from '@/lib/api-client'
import { fetchMediaBlob, listMedia } from '@/features/media/api'
import { buildZip } from './zip'

const formats = {
  txt: ['txt', 'text/plain'],
  markdown: ['md', 'text/markdown'],
  html: ['html', 'text/html'],
  json: ['json', 'application/json'],
  jsonl: ['jsonl', 'application/x-ndjson'],
  csv: ['csv', 'text/csv'],
  zip: ['zip', 'application/zip'],
} as const
export type ExportFormat = keyof typeof formats

interface ExportContact {
  id: string
  displayName: string
  kind: 'direct' | 'group'
}

interface ExportMessage {
  externalId: string | null
  conversationExternalId: string | null
  conversationTitle: string
  senderId: string | null
  senderName: string | null
  senderIsSelf: boolean
  kind: string
  content: string | null
  sentAt: string
  metadata: Record<string, unknown>
}

interface ExportPage {
  contact: { source: string; externalId: string | null; name: string }
  items: ExportMessage[]
  next: { snapshot: string; afterId: string; afterAt: string } | null
}

const kindLabels: Record<string, string> = {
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

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  )
}

function markdown(value: string): string {
  return escapeHtml(value).replace(/[\\`*_{}[\]()#+\-.!|~]/g, '\\$&')
}

function csvCell(value: string): string {
  // Spreadsheet applications can evaluate a quoted cell as a formula.
  const safe = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(value) ? `'${value}` : value
  return `"${safe.replace(/"/g, '""')}"`
}

function boundedString(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 200 ? value : null
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function exportRow(message: ExportMessage, contact: ExportPage['contact']) {
  const metadata = object(message.metadata) ?? {}
  const kind = message.kind
  const media = Array.isArray(metadata.media)
    ? metadata.media.slice(0, 100).flatMap((value: unknown) => {
        const entry = object(value)
        if (
          !entry ||
          typeof entry.kind !== 'string' ||
          !['image', 'voice', 'video', 'file', 'sticker'].includes(entry.kind)
        )
          return []
        const name = boundedString(entry.name)
        const id = boundedString(entry.sourceId)
        const sha256 = id && /^[a-f0-9]{64}$/.test(id) ? id : null
        return [
          {
            kind: entry.kind,
            name:
              name && !/[\\/:]/.test(name) && [...name].every((char) => char.charCodeAt(0) >= 32)
                ? name
                : null,
            sourceId: id && /^[A-Za-z0-9_-]+$/.test(id) ? id : null,
            sha256,
            mime: boundedString(entry.mime),
            status: boundedString(entry.status),
          },
        ]
      })
    : []
  const account =
    contact.source === 'qq' ? /^qq:([1-9]\d{4,19}):/.exec(contact.externalId ?? '')?.[1] : null
  return {
    platform: contact.source,
    accountId: account ?? null,
    conversationId: message.conversationExternalId,
    conversation: message.conversationTitle,
    messageId: boundedString(metadata.sourceMessageId) ?? message.externalId,
    senderId: message.senderId,
    sender: message.senderIsSelf ? '我' : (message.senderName ?? '未知发送者'),
    senderIsSelf: message.senderIsSelf,
    time: message.sentAt,
    type: kind,
    content: message.content,
    media,
    replyTo: boundedString(metadata.sourceReplyId),
    originalType:
      boundedString(metadata.originalType) ??
      (Number.isSafeInteger(metadata.localType) ? (metadata.localType as number) : null),
  }
}

type Row = ReturnType<typeof exportRow>

function presentation(row: Row) {
  const type = kindLabels[row.type] ?? row.type
  const content = row.content ?? (row.type === 'text' ? '' : `[${type}]`)
  const references = [
    ...(row.messageId ? [`消息 ID ${row.messageId}`] : []),
    ...(row.replyTo ? [`引用 ${row.replyTo}`] : []),
    ...row.media.map(
      (media) =>
        `${kindLabels[media.kind] ?? media.kind} ${media.name ?? media.sourceId ?? '（无文件引用）'}`,
    ),
  ].join(' · ')
  return { type, content, references }
}

function renderRow(
  format: ExportFormat,
  row: Row,
  first: boolean,
  images?: Map<string, string>,
): string {
  if (format === 'json') return `${first ? '' : ','}\n${JSON.stringify(row)}`
  if (format === 'jsonl') return `${JSON.stringify(row)}\n`
  const { type, content, references } = presentation(row)
  if (format === 'html') {
    const figures = row.media
      .filter(
        (media) =>
          media.sha256 && images?.has(media.sha256) && ['image', 'sticker'].includes(media.kind),
      )
      .map((media) => {
        const label = kindLabels[media.kind] ?? media.kind
        return `<figure><img src="${images?.get(media.sha256 as string)}" alt="${escapeHtml(label)}" loading="lazy"><figcaption>${escapeHtml(label)}${media.name ? ` · ${escapeHtml(media.name)}` : ''}</figcaption></figure>`
      })
      .join('')
    return `<article><header>${escapeHtml(row.sender)} · ${escapeHtml(row.time)} · ${escapeHtml(type)} · ${escapeHtml(row.conversation)}</header><p>${escapeHtml(content)}</p>${figures}<small>${escapeHtml(references)}</small></article>\n`
  }
  if (format === 'markdown') {
    const context = [row.sender, row.time, type, row.conversation].map(markdown).join(' · ')
    const quoted = content
      .split(/\r?\n/)
      .map((line) => `> ${markdown(line)}`)
      .join('\n')
    return `**${context}**\n\n${quoted}\n\n${references ? `${markdown(references)}\n\n` : ''}`
  }
  if (format === 'csv')
    return (
      [row.time, row.sender, type, content, row.conversation, references].map(csvCell).join(',') +
      '\r\n'
    )
  return `${row.time} ${row.sender} · ${type} · ${row.conversation}\n${content}${references ? `\n${references}` : ''}\n\n`
}

function renderHeader(
  format: ExportFormat,
  contact: ExportPage['contact'],
  options: ExportOptions,
): string {
  const range = { start: options.start ?? null, end: options.end ?? null }
  const title = `${contact.name}（${options.contact.kind === 'group' ? '群聊' : '单聊'}）`
  if (format === 'json')
    return `{"contact":${JSON.stringify({ name: contact.name, kind: options.contact.kind, platform: contact.source })},"range":${JSON.stringify(range)},"messages":[`
  if (format === 'jsonl') return ''
  if (format === 'csv') return '\uFEFF时间,发送者,类型,内容,会话,来源标识\r\n'
  if (format === 'markdown') return `# ${markdown(title)}\n\n`
  if (format === 'txt') return `${title}\n\n`
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem}article{border:1px solid #ccc;border-radius:8px;padding:1rem;margin:1rem 0}article p{white-space:pre-wrap;overflow-wrap:anywhere}header,small,figcaption{color:#555}figure{margin:.75rem 0}figure img{max-width:100%;height:auto;border-radius:6px}</style><body><h1>${escapeHtml(title)}</h1>\n`
}

interface WritableFile {
  write: (content: string) => Promise<void>
  close: () => Promise<void>
  abort: () => Promise<void>
}

interface SaveFilePickerWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName: string
    types: Array<{ description: string; accept: Record<string, string[]> }>
  }) => Promise<{ createWritable: () => Promise<WritableFile> }>
}

interface ExportOptions {
  token: string
  contact: ExportContact
  format: ExportFormat
  start?: string
  end?: string
}

/**
 * HTML 离线查看媒体：把消息引用的图片内联为 data URL。
 * 单张超过 4 MiB、总量超过 24 MiB 或数量超过 60 张时跳过，避免导出文件不可用。
 */
const INLINE_MAX_FILE = 4 * 1024 * 1024
const INLINE_MAX_TOTAL = 24 * 1024 * 1024
const INLINE_MAX_COUNT = 60

interface InlineBudget {
  bytes: number
  count: number
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('无法读取图片数据'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取媒体失败'))
    reader.readAsDataURL(blob)
  })
}

async function inlineRowMedia(
  row: Row,
  token: string,
  images: Map<string, string>,
  budget: InlineBudget,
): Promise<void> {
  for (const media of row.media) {
    const sha = media.sha256
    if (!sha || images.has(sha) || !['image', 'sticker'].includes(media.kind)) continue
    if (budget.count >= INLINE_MAX_COUNT || budget.bytes >= INLINE_MAX_TOTAL) continue
    try {
      const blob = await fetchMediaBlob(token, sha)
      if (!blob.type.startsWith('image/') || blob.size > INLINE_MAX_FILE) continue
      if (budget.bytes + blob.size > INLINE_MAX_TOTAL) continue
      const dataUrl = await blobToDataUrl(blob)
      images.set(sha, dataUrl)
      budget.bytes += blob.size
      budget.count += 1
    } catch {
      // 单张媒体读取失败不影响其余消息导出，状态占位仍保留。
    }
  }
}

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

const MEDIA_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
}

export async function exportConversation(
  options: ExportOptions,
): Promise<{ count: number; fileName: string; method: 'picker' | 'download' }> {
  const { format, contact, token } = options
  if (format === 'zip') return exportConversationZip(options)
  const [extension, mime] = formats[format]
  const safeName = [...contact.displayName]
    .map((char) => (char.charCodeAt(0) < 32 || /[\\/:*?"<>|]/.test(char) ? '_' : char))
    .slice(0, 60)
    .join('')
  const fileName = `${safeName || 'chat'}-${new Date().toISOString().slice(0, 10)}.${extension}`
  const pickerWindow = window as SaveFilePickerWindow
  // Invoke the picker inside the click's user activation, before any API request.
  let handle
  try {
    handle = await pickerWindow.showSaveFilePicker?.({
      suggestedName: fileName,
      types: [{ description: '聊天记录文件', accept: { [mime]: [`.${extension}`] } }],
    })
  } catch (error) {
    if (!(
      error instanceof DOMException && ['SecurityError', 'NotSupportedError'].includes(error.name)
    ))
      throw error
  }
  const writable = await handle?.createWritable()
  const fallback: string[] = []
  let bytes = 0
  const encoder = new TextEncoder()
  const write = async (chunk: string) => {
    if (writable) {
      await writable.write(chunk)
      return
    }
    bytes += encoder.encode(chunk).byteLength
    if (bytes > 16 * 1024 * 1024)
      throw new Error('当前浏览器不支持流式保存，下载上限为 16 MiB。请缩小时间范围。')
    fallback.push(chunk)
  }

  const search = new URLSearchParams({ contactId: contact.id })
  if (options.start) search.set('start', options.start)
  if (options.end) search.set('end', options.end)
  let count = 0
  const images = new Map<string, string>()
  const budget: InlineBudget = { bytes: 0, count: 0 }
  try {
    for (;;) {
      const page = await apiRequest<ExportPage>(`/api/v1/messages/export-page?${search}`, { token })
      if (count === 0) {
        if (!page.items.length) throw new Error('所选时间范围内没有可导出的消息')
        await write(renderHeader(format, page.contact, options))
      }
      const rows = page.items.map((message) => exportRow(message, page.contact))
      if (format === 'html') {
        // 仅当消息确实引用已提取媒体时才读取文件；普通导出不会触碰媒体。
        await Promise.all(rows.map((row) => inlineRowMedia(row, token, images, budget)))
      }
      const chunk = rows.map((row) => renderRow(format, row, count++ === 0, images)).join('')
      await write(chunk)
      if (!page.next) break
      if (search.get('afterId') === page.next.afterId)
        throw new Error('导出分页没有前进，已停止保存')
      for (const [key, value] of Object.entries(page.next)) search.set(key, value)
    }
    if (format === 'json') await write(`\n],"count":${count}}\n`)
    if (format === 'html') await write('</body></html>\n')
    if (writable) {
      await writable.close()
      return { count, fileName, method: 'picker' }
    }
  } catch (error) {
    await writable?.abort().catch(() => undefined)
    throw error
  }

  const url = URL.createObjectURL(new Blob(fallback, { type: `${mime};charset=utf-8` }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
  return { count, fileName, method: 'download' }
}

/**
 * 完整聊天记录 ZIP：chat.txt + chat.json + media/<sha>.<ext>。
 *
 * 只有用户显式选择 ZIP 才会打包媒体；单文件超过 20 MiB 或总量超过 200 MiB 时跳过，
 * 文本消息始终完整导出，不因媒体缺失而失败。
 */
export async function exportConversationZip(
  options: ExportOptions,
): Promise<{ count: number; fileName: string; method: 'download' }> {
  const { contact, token } = options
  const safeName = [...contact.displayName]
    .map((char) => (char.charCodeAt(0) < 32 || /[\\/:*?"<>|]/.test(char) ? '_' : char))
    .slice(0, 60)
    .join('')
  const fileName = `${safeName || 'chat'}-${new Date().toISOString().slice(0, 10)}.zip`
  const search = new URLSearchParams({ contactId: contact.id })
  if (options.start) search.set('start', options.start)
  if (options.end) search.set('end', options.end)

  const rows: Row[] = []
  let pageContact: ExportPage['contact'] = {
    source: contact.kind === 'group' ? 'wechat' : 'wechat',
    externalId: null,
    name: contact.displayName,
  }
  for (;;) {
    const page = await apiRequest<ExportPage>(`/api/v1/messages/export-page?${search}`, { token })
    pageContact = page.contact
    if (rows.length === 0 && page.items.length === 0) {
      throw new Error('所选时间范围内没有可导出的消息')
    }
    rows.push(...page.items.map((message) => exportRow(message, page.contact)))
    if (!page.next) break
    if (search.get('afterId') === page.next.afterId) throw new Error('导出分页没有前进，已停止保存')
    for (const [key, value] of Object.entries(page.next)) search.set(key, value)
  }

  const encoder = new TextEncoder()
  const textBody = rows.map((row) => renderRow('txt', row, false)).join('')
  const jsonBody =
    renderHeader('json', pageContact, options) +
    rows.map((row) => JSON.stringify(row)).join(',\n') +
    `\n],"count":${rows.length}}\n`

  const entries = [
    {
      name: 'chat.txt',
      data: encoder.encode(renderHeader('txt', pageContact, options) + textBody),
    },
    { name: 'chat.json', data: encoder.encode(jsonBody) },
  ]
  const shas = [
    ...new Set(
      rows.flatMap((row) =>
        row.media
          .filter((media) => media.sha256 && ['image', 'sticker'].includes(media.kind))
          .map((media) => media.sha256 as string),
      ),
    ),
  ]
  let total = 0
  const thumbnails = new Map<string, string>()
  try {
    // 缩略图与消息关联信息一起打包；读取失败不影响原图与文本导出。
    const items = await listMedia(token, contact.id, { limit: 5000 })
    for (const item of items) {
      if (item.sha256 && item.thumbSha256) thumbnails.set(item.sha256, item.thumbSha256)
    }
  } catch {
    // 没有媒体统计时只导出原图引用。
  }
  for (const sha of shas) {
    if (total >= 200 * 1024 * 1024) break
    try {
      const blob = await fetchMediaBlob(token, sha)
      if (blob.size > 20 * 1024 * 1024 || total + blob.size > 200 * 1024 * 1024) continue
      const extension = MEDIA_EXT[blob.type] ?? 'bin'
      entries.push({
        name: `media/${sha}.${extension}`,
        data: new Uint8Array(await blob.arrayBuffer()),
      })
      total += blob.size

      const thumbSha = thumbnails.get(sha)
      if (thumbSha && total < 200 * 1024 * 1024) {
        try {
          const thumb = await fetchMediaBlob(token, thumbSha)
          if (thumb.size <= 2 * 1024 * 1024) {
            entries.push({
              name: `media/thumbnails/${thumbSha}.${MEDIA_EXT[thumb.type] ?? 'bin'}`,
              data: new Uint8Array(await thumb.arrayBuffer()),
            })
            total += thumb.size
          }
        } catch {
          // 缩略图缺失时保留原图即可。
        }
      }
    } catch {
      // 媒体缺失时仍导出文本，占位信息保留在 chat.txt / chat.json 中。
    }
  }

  downloadBlob(buildZip(entries), fileName)
  return { count: rows.length, fileName, method: 'download' }
}
