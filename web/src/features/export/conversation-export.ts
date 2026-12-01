import { apiRequest } from '@/lib/api-client'

/**
 * 把真实聊天记录导出为本地文件。
 * 数据来自云端已导入的消息（与页面展示同一来源），不包含 Key、令牌或内部标识。
 */

export type ExportFormat = 'json' | 'txt' | 'markdown' | 'html' | 'csv'

export interface ExportContact {
  id: string
  displayName: string
  kind: 'direct' | 'group'
}

interface ExportMessage {
  id: string
  externalId: string | null
  senderName: string | null
  senderIsSelf: boolean
  kind: string
  content: string | null
  sentAt: string
}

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

/** 非文本消息只输出类型占位，不编造正文。 */
function bodyOf(message: ExportMessage): string {
  if (message.kind === 'text') return message.content ?? ''
  return `[${KIND_LABEL[message.kind] ?? message.kind}]`
}

function senderOf(message: ExportMessage): string {
  return message.senderIsSelf ? '我' : (message.senderName ?? '未知发送者')
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export async function fetchConversationMessages(
  token: string,
  params: { contactId: string; start?: string; end?: string },
): Promise<{ items: ExportMessage[]; total: number }> {
  const pageSize = 500
  const items: ExportMessage[] = []
  let offset = 0
  let total = 0
  for (;;) {
    const search = new URLSearchParams({
      contactId: params.contactId,
      limit: String(pageSize),
      offset: String(offset),
    })
    if (params.start) search.set('start', params.start)
    if (params.end) search.set('end', params.end)
    const data = await apiRequest<{ items: ExportMessage[]; total: number }>(
      `/api/v1/messages?${search.toString()}`,
      { token },
    )
    total = data.total
    items.push(...data.items)
    offset += data.items.length
    if (data.items.length < pageSize || offset >= total) break
  }
  return { items, total }
}

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function serializeConversation(
  format: ExportFormat,
  contact: ExportContact,
  messages: ExportMessage[],
  range: { start?: string; end?: string },
): { content: string; mime: string; extension: string } {
  const rows = messages.map((message) => ({
    time: formatTime(message.sentAt),
    sender: senderOf(message),
    type: KIND_LABEL[message.kind] ?? message.kind,
    content: bodyOf(message),
  }))

  if (format === 'json') {
    return {
      mime: 'application/json;charset=utf-8',
      extension: 'json',
      content: JSON.stringify(
        {
          contact: { id: contact.id, name: contact.displayName, kind: contact.kind },
          range: { start: range.start ?? null, end: range.end ?? null },
          exportedAt: new Date().toISOString(),
          count: rows.length,
          messages: rows,
        },
        null,
        2,
      ),
    }
  }

  if (format === 'txt') {
    const header = `${contact.displayName}（${contact.kind === 'group' ? '群聊' : '单聊'}） 共 ${rows.length} 条\n\n`
    return {
      mime: 'text/plain;charset=utf-8',
      extension: 'txt',
      content: header + rows.map((row) => `${row.time} ${row.sender}：${row.content}`).join('\n'),
    }
  }

  if (format === 'markdown') {
    const lines = [
      `# ${contact.displayName}`,
      '',
      `- 类型：${contact.kind === 'group' ? '群聊' : '单聊'}`,
      `- 消息数：${rows.length}`,
      range.start ? `- 开始：${formatTime(range.start)}` : '- 开始：不限',
      range.end ? `- 结束：${formatTime(range.end)}` : '- 结束：不限',
      '',
      '---',
      '',
      ...rows.map((row) => `**${row.sender}** · ${row.time} · _${row.type}_\n\n${row.content}\n`),
    ]
    return { mime: 'text/markdown;charset=utf-8', extension: 'md', content: lines.join('\n') }
  }

  if (format === 'csv') {
    const lines = ['时间,发送者,类型,内容']
    for (const row of rows) {
      lines.push([row.time, row.sender, row.type, row.content].map(csvCell).join(','))
    }
    // BOM 让 Excel 正确识别 UTF-8 中文
    return {
      mime: 'text/csv;charset=utf-8',
      extension: 'csv',
      content: `\uFEFF${lines.join('\r\n')}`,
    }
  }

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><title>${escapeHtml(contact.displayName)} 聊天记录</title>
<style>
body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f7f5f0;color:#22201c;margin:0;padding:24px}
h1{font-size:20px;margin:0 0 4px}
.meta{color:#6b655c;font-size:12px;margin-bottom:20px}
.msg{display:flex;flex-direction:column;gap:4px;margin:0 0 14px}
.head{font-size:11px;color:#8a8378}
.bubble{background:#fff;border:1px solid #e6e0d6;border-radius:10px;padding:8px 12px;max-width:720px;white-space:pre-wrap;line-height:1.6;font-size:14px}
.self .bubble{background:#e8f1ec;border-color:#cfe2d7}
</style></head><body>
<h1>${escapeHtml(contact.displayName)}</h1>
<div class="meta">${contact.kind === 'group' ? '群聊' : '单聊'} · 共 ${rows.length} 条 · 导出于 ${escapeHtml(new Date().toLocaleString('zh-CN'))}</div>
${rows
  .map(
    (row) => `<div class="msg${row.sender === '我' ? ' self' : ''}">
<div class="head">${escapeHtml(row.sender)} · ${escapeHtml(row.time)} · ${escapeHtml(row.type)}</div>
<div class="bubble">${escapeHtml(row.content)}</div>
</div>`,
  )
  .join('\n')}
</body></html>`
  return { mime: 'text/html;charset=utf-8', extension: 'html', content: html }
}

function safeName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'chat'
}

interface SaveFilePickerWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName?: string
    types?: Array<{ description: string; accept: Record<string, string[]> }>
  }) => Promise<{ createWritable: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }> }>
}

/** 优先使用系统保存对话框；不支持时退回浏览器下载。 */
export async function saveLocalFile(
  fileName: string,
  content: string,
  mime: string,
): Promise<'picker' | 'download'> {
  const picker = (window as SaveFilePickerWindow).showSaveFilePicker
  if (picker) {
    try {
      const handle = await picker({
        suggestedName: fileName,
        types: [{ description: '聊天记录文件', accept: { [mime]: [`.${fileName.split('.').pop()}`] } }],
      })
      const writable = await handle.createWritable()
      await writable.write(content)
      await writable.close()
      return 'picker'
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      // 其它错误退回下载
    }
  }
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
  return 'download'
}

export async function exportConversation(options: {
  token: string
  contact: ExportContact
  format: ExportFormat
  start?: string
  end?: string
}): Promise<{ count: number; fileName: string; method: 'picker' | 'download' }> {
  const { items } = await fetchConversationMessages(options.token, {
    contactId: options.contact.id,
    start: options.start,
    end: options.end,
  })
  if (items.length === 0) {
    throw new Error('所选时间范围内没有可导出的消息')
  }
  const { content, mime, extension } = serializeConversation(
    options.format,
    options.contact,
    items,
    { start: options.start, end: options.end },
  )
  const stamp = new Date().toISOString().slice(0, 10)
  const fileName = `${safeName(options.contact.displayName)}-${stamp}.${extension}`
  const method = await saveLocalFile(fileName, content, mime)
  return { count: items.length, fileName, method }
}
