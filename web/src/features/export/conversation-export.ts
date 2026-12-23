import { apiRequest } from '@/lib/api-client'
import { fetchMediaBlob, listMedia } from '@/features/media/api'
import { assetUrl } from '@/lib/assets'
import { htmlStart } from './offline-html'
import { streamZip } from './zip'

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

export interface ExportContact {
  avatarUrl?: string | null
  source?: string
  metadata?: Record<string, unknown>
  snapshot?: string
  expected?: number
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
    formatVersion: 'relation.chat.v1',
    externalId: message.externalId,
    quote:
      typeof object(metadata.quote)?.text === 'string'
        ? {
            text: String(object(metadata.quote)?.text),
            senderName: boundedString(object(metadata.quote)?.senderName),
          }
        : null,
    platform: contact.source,
    accountId: account ?? /^wx:([^:]+):/.exec(contact.externalId ?? '')?.[1] ?? null,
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
  const content =
    (row.quote ? `引用 ${row.quote.senderName ?? ''}：${row.quote.text}\n` : '') +
    (row.content ?? (row.type === 'text' ? '' : `[${type}]`))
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

function renderRow(format: ExportFormat, row: Row, first: boolean, day?: string): string {
  if (format === 'json') return `${first ? '' : ','}\n${JSON.stringify(row)}`
  if (format === 'jsonl') return `${JSON.stringify(row)}\n`
  const { type, content, references } = presentation(row)
  if (format === 'markdown') {
    const context = [row.sender, row.time, type, row.conversation].map(markdown).join(' · ')
    const quoted = content
      .split(/\r?\n/)
      .map((line) => `> ${markdown(line)}`)
      .join('\n')
    return `${day ? '## ' + day + '\n\n' : ''}**${context}**\n\n${quoted}\n\n${references ? `${markdown(references)}\n\n` : ''}`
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
    return `{"formatVersion":"relation.chat.v1","contact":${JSON.stringify({ name: contact.name, kind: options.contact.kind, platform: contact.source })},"range":${JSON.stringify(range)},"messages":[`
  if (format === 'jsonl') return ''
  if (format === 'csv') return '\uFEFF时间,发送者,类型,内容,会话,来源标识\r\n'
  if (format === 'markdown') return `# ${markdown(title)}\n\n`
  if (format === 'txt') return `${title}\n\n`
  return htmlStart(title, crypto.randomUUID().replaceAll('-', ''), options.avatar ?? '')
}

interface WritableFile {
  write: (content: string | Uint8Array) => Promise<void>
  close: () => Promise<void>
  abort: () => Promise<void>
}
interface SaveFilePickerWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName: string
    types: Array<{ description: string; accept: Record<string, string[]> }>
  }) => Promise<{ createWritable: () => Promise<WritableFile>; getFile?: () => Promise<File> }>
}

export interface ExportOptions {
  token: string
  contact: ExportContact
  format: ExportFormat
  start?: string
  end?: string
  signal?: AbortSignal
  onProgress?: (n: number) => void
  anonymous?: boolean
  excludeSystem?: boolean
  hideTime?: boolean
  hideMedia?: boolean
  hideQuote?: boolean
  includeAvatar?: boolean
  avatar?: string
  rangeName?: string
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

function queryFor(o: ExportOptions) {
  const params = new URLSearchParams({ contactId: o.contact.id })
  if (o.start) params.set('start', o.start)
  if (o.end) params.set('end', o.end)
  if (o.excludeSystem) params.set('excludeSystem', '1')
  if (o.contact.snapshot) params.set('snapshot', o.contact.snapshot)
  return params
}

export async function estimateExport(o: ExportOptions) {
  const p = queryFor(o)
  p.set('countOnly', '1')
  return apiRequest<{ count: number; snapshot: string }>(
    '/api/v1/messages/export-page?' + p.toString(),
    {
      token: o.token,
      signal: o.signal,
    },
  )
}

function filename(o: ExportOptions, index: number) {
  const raw = o.anonymous ? '会话' : o.contact.displayName
  const name = [...raw]
    .map((c) => (c.charCodeAt(0) < 32 || /[\\/:*?"<>|]/.test(c) ? '_' : c))
    .slice(0, 48)
    .join('')
    .replace(/[. ]+$/, '')
  return (
    String(index + 1).padStart(2, '0') +
    '-' +
    (name || '聊天') +
    '-' +
    (o.rangeName ?? '全部时间') +
    '.' +
    formats[o.format][0]
  )
}

async function renderConversation(
  o: ExportOptions,
  write: (part: string) => Promise<void>,
  mediaIds?: Set<string>,
) {
  const { contact, token, format, signal } = o
  const search = queryFor(o)
  let count = 0,
    lastDay = ''
  const images = new Map<string, string>(),
    aliases = new Map<string, string>()
  const budget = { bytes: 0, count: 0 }
  let avatar = ''
  if (
    format === 'html' &&
    o.includeAvatar &&
    !o.anonymous &&
    contact.kind === 'direct' &&
    contact.avatarUrl?.startsWith('/api/v1/qq-avatars/')
  ) {
    try {
      const response = await fetch(assetUrl(contact.avatarUrl)!, { signal, redirect: 'error' })
      if (response.ok) {
        const blob = await response.blob()
        if (/^image\/(png|jpeg|webp|gif)$/.test(blob.type) && blob.size <= 1024 * 1024)
          avatar = await blobToDataUrl(blob)
      }
    } catch {
      signal?.throwIfAborted()
    }
  }
  for (;;) {
    signal?.throwIfAborted()
    const page = await apiRequest<ExportPage>('/api/v1/messages/export-page?' + search.toString(), {
      token,
      signal,
    })
    if (count === 0) {
      if (!page.items.length) throw new Error('所选范围没有消息，或数据已变化，请刷新后重试')
      await write(
        renderHeader(
          format,
          { ...page.contact, name: o.anonymous ? '会话' : page.contact.name },
          { ...o, avatar },
        ),
      )
    }
    const rows = page.items.map((m) => {
      const r = exportRow(m, page.contact)
      r.accountId ??= boundedString(contact.metadata?.accountWxid)
      if (o.hideTime) r.time = ''
      if (o.hideQuote) {
        r.quote = null
        r.replyTo = null
      }
      if (o.hideMedia && ['image', 'voice', 'video', 'file', 'sticker'].includes(r.type)) {
        r.media = []
        if (!r.content || /^\[[^\]]+\]$/.test(r.content)) r.content = ''
      }
      if (o.anonymous) {
        const key = r.senderId || r.sender
        if (!aliases.has(key)) aliases.set(key, '成员 ' + (aliases.size + 1))
        r.sender = r.senderIsSelf ? '我' : aliases.get(key)!
        r.accountId = r.senderId = r.conversationId = r.messageId = r.externalId = r.replyTo = null
        r.conversation = '会话'
        if (r.quote) r.quote.senderName = null
        r.media = []
      }
      if (mediaIds)
        for (const m of r.media)
          if (m.sha256 && ['image', 'sticker'].includes(m.kind)) mediaIds.add(m.sha256)
      return { ...r, conversationKind: contact.kind }
    })
    if (format === 'html') {
      for (const r of rows) {
        signal?.throwIfAborted()
        if (!o.hideMedia) await inlineRowMedia(r, token, images, budget)
      }
      const records = rows.map((r) => {
        const { type, references } = presentation(r)
        return {
          sender: r.sender,
          self: r.senderIsSelf,
          time: r.time,
          type,
          content: r.content ?? '[' + type + ']',
          references,
          quote: r.quote ? [r.quote.senderName, r.quote.text].filter(Boolean).join(' · ') : '',
          images: r.media.flatMap((m) =>
            m.sha256 && images.has(m.sha256) ? [images.get(m.sha256)] : [],
          ),
        }
      })
      await write('<template>' + escapeHtml(JSON.stringify(records)) + '</template>\n')
      count += rows.length
    } else {
      await write(
        rows
          .map((r) => {
            const day = r.time ? new Date(r.time).toLocaleDateString('zh-CN') : ''
            const heading = day !== lastDay ? day : ''
            lastDay = day
            return renderRow(format, r, count++ === 0, heading)
          })
          .join(''),
      )
    }
    o.onProgress?.(rows.length)
    if (!page.next) break
    if (search.get('afterId') === page.next.afterId) throw new Error('导出分页没有前进，已停止保存')
    for (const [k, v] of Object.entries(page.next)) search.set(k, v)
  }
  if (contact.expected !== undefined && contact.expected !== count)
    throw new Error('消息数量发生变化，请重新估算后导出')
  if (format === 'json') await write('\n],"count":' + count + '}\n')
  if (format === 'html') await write('</body></html>\n')
  return count
}

export async function exportMany(options: ExportOptions, contacts: ExportContact[]) {
  const multi = contacts.length > 1
  const [extension, mime] = formats[multi ? 'zip' : options.format]
  const fileName = multi
    ? 'Relation-' + (options.rangeName ?? '全部时间') + '.zip'
    : filename(options, 0)
  let handle
  try {
    handle = await (window as SaveFilePickerWindow).showSaveFilePicker?.({
      suggestedName: fileName,
      types: [{ description: '聊天记录', accept: { [mime]: ['.' + extension] } }],
    })
  } catch (e) {
    if (!(e instanceof DOMException && ['SecurityError', 'NotSupportedError'].includes(e.name)))
      throw e
  }
  const writable = await handle?.createWritable()
  const chunks: BlobPart[] = []
  let bytes = 0,
    count = 0
  const write = async (chunk: string | Uint8Array) => {
    options.signal?.throwIfAborted()
    if (writable) {
      await writable.write(chunk)
      return
    }
    bytes += typeof chunk === 'string' ? new TextEncoder().encode(chunk).length : chunk.byteLength
    if (bytes > 16 * 1024 * 1024)
      throw new Error('此浏览器不支持流式保存，请使用桌面版或缩小至 16 MiB 内')
    chunks.push(typeof chunk === 'string' ? chunk : new Uint8Array(chunk))
  }
  try {
    if (multi) {
      const zip = streamZip(write)
      for (const [index, contact] of contacts.entries()) {
        const o = { ...options, contact }
        await zip.entry(filename(o, index), async (append) => {
          count += await renderConversation(o, append)
        })
      }
      await zip.finish()
    } else if (options.format === 'zip') {
      const zip = streamZip(write)
      const shas = new Set<string>()
      await zip.entry('chat.txt', async (append) => {
        count = await renderConversation(
          { ...options, format: 'txt', onProgress: undefined },
          append,
        )
      })
      await zip.entry('chat.json', async (append) => {
        if (count !== (await renderConversation({ ...options, format: 'json' }, append, shas)))
          throw new Error('消息数量变化，请重新导出')
      })
      await addMedia(zip, options, shas)
      await zip.finish()
    } else count = await renderConversation(options, write)
    options.signal?.throwIfAborted()
    if (writable) await writable.close()
    else downloadBlob(new Blob(chunks, { type: mime }), fileName)
    return {
      count,
      fileName,
      method: writable ? ('picker' as const) : ('download' as const),
      getFile: handle?.getFile?.bind(handle),
    }
  } catch (e) {
    await writable?.abort().catch(() => undefined)
    throw e
  }
}
export async function exportConversation(options: ExportOptions) {
  return exportMany(options, [options.contact])
}

/**
 * 完整聊天记录 ZIP：chat.txt + chat.json + media/<sha>.<ext>。
 *
 * 只有用户显式选择 ZIP 才会打包媒体；单文件超过 20 MiB 或总量超过 200 MiB 时跳过，
 * 文本消息始终完整导出，不因媒体缺失而失败。
 */
async function addMedia(
  zip: ReturnType<typeof streamZip>,
  options: ExportOptions,
  shas: Set<string>,
) {
  const { token, contact, signal } = options
  if (!shas.size) return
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
  const added = new Set<string>()
  async function append(sha: string, thumb = false) {
    signal?.throwIfAborted()
    if (added.has(sha) || !/^[0-9a-f]{64}$/i.test(sha)) return
    const blob = await fetchMediaBlob(token, sha).catch(() => null)
    if (
      !blob ||
      blob.size > (thumb ? 2 : 20) * 1024 * 1024 ||
      total + blob.size > 200 * 1024 * 1024
    )
      return
    const path =
      (thumb ? 'media/thumbnails/' : 'media/') + sha + '.' + (MEDIA_EXT[blob.type] ?? 'bin')
    await zip.entry(path, async (write) => write(new Uint8Array(await blob.arrayBuffer())))
    added.add(sha)
    total += blob.size
  }
  for (const sha of shas) {
    if (total >= 200 * 1024 * 1024) break
    await append(sha)
    const thumb = thumbnails.get(sha)
    if (thumb) await append(thumb, true)
  }
}
