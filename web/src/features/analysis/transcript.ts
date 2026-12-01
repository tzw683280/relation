import {
  ANALYSIS_TEXT_VERSION,
  normalizeAnalysisText,
} from '@/features/analysis/analysis-text'
import type { AnalysisSourceMessage } from '@/features/analysis/cloud-analysis'
import { formatTime } from '@/features/analysis/cloud-analysis'

/**
 * 统一的聊天文本表示与文件解析。
 * 联系人云端记录与上传文件都会先转换成 AnalysisSourceMessage，
 * 再渲染成同一种 TXT 风格文本：`[消息ID] 时间 发送者：正文`。
 */

function collapse(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n+/g, ' / ').trim()
}

export function renderMessageLine(message: AnalysisSourceMessage): string {
  // 非文本只保留最短标记；文本消息去掉系统生成的冗余说明，其余原样保留。
  const text = normalizeAnalysisText(message)
  return `[${message.id}] ${message.timeLabel} ${message.sender}：${collapse(text)}`
}

export function renderTranscript(messages: AnalysisSourceMessage[]): string {
  return messages.map(renderMessageLine).join('\n')
}

/**
 * 消息集合指纹：用于判断已有阅读进度/缓存是否还能复用。
 *
 * 同时覆盖消息 ID、时间、发送者与正文，并带上标准化规则版本；
 * 任一消息内容、顺序或规则版本变化都会得到不同指纹，避免把旧分析结果当成本次结果。
 */
export function messageSetFingerprint(messages: AnalysisSourceMessage[]): string {
  let hash = 5381
  for (const message of messages) {
    const sample = `${message.id}\u0000${message.timestamp ?? ''}\u0000${message.sender}\u0000${message.text}\u0001`
    for (let index = 0; index < sample.length; index += 1) {
      hash = ((hash << 5) + hash + sample.charCodeAt(index)) | 0
    }
  }
  return `msgs:v${ANALYSIS_TEXT_VERSION}:${messages.length}:${(hash >>> 0).toString(36)}`
}

/* -------------------------------------------------------------------------- */
/* 文件解析                                                                    */
/* -------------------------------------------------------------------------- */

export interface ParsedChatFile {
  messages: AnalysisSourceMessage[]
  warnings: string[]
}

const TIME_STAMP = String.raw`\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\s+\d{1,2}:\d{2}(?::\d{2})?`
const HEADER_RE = new RegExp(String.raw`^\[?(${TIME_STAMP})\]?\s*(.*)$`)
const SENDER_TIME_RE = new RegExp(String.raw`^(.{1,24}?)\s+(${TIME_STAMP})$`)

function parseStamp(raw: string): number | null {
  const match = raw.match(
    /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/,
  )
  if (!match) return null
  const [, y, mo, d, h, mi, s] = match
  const date = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s ?? 0),
  )
  return Number.isNaN(date.getTime()) ? null : date.getTime()
}

function splitSpeaker(rest: string): { sender: string; text: string } | null {
  const match = rest.match(/^(.{1,40}?)\s*[：:]\s*([\s\S]*)$/)
  if (!match) return null
  return { sender: (match[1] ?? '').trim(), text: (match[2] ?? '').trim() }
}

function makeId(index: number): string {
  return `f-${index + 1}`
}

function toMessage(
  index: number,
  sender: string,
  text: string,
  timestamp: number | null,
): AnalysisSourceMessage {
  return {
    id: makeId(index),
    externalId: null,
    sender: sender || '未知发送者',
    senderIsSelf: sender === '我' || sender === 'Me' || sender === '自己',
    timestamp,
    timeLabel: formatTime(timestamp),
    text,
  }
}

/** 解析 TXT 风格聊天记录；尽量保留顺序、发送者、时间与正文。 */
export function parseTxtChat(text: string): ParsedChatFile {
  const warnings: string[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const messages: AnalysisSourceMessage[] = []
  let pendingSender: string | null = null
  let pendingTime: number | null = null

  const push = (sender: string, body: string, stamp: number | null) => {
    const cleaned = body.trim()
    if (!cleaned) return
    messages.push(toMessage(messages.length, sender, cleaned, stamp))
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    const senderTime = line.match(SENDER_TIME_RE)
    if (senderTime) {
      // 微信导出常见：发送者 + 时间单独一行，正文在下一行。
      pendingSender = senderTime[1]?.trim() ?? null
      pendingTime = parseStamp(senderTime[2] ?? '')
      continue
    }

    const header = line.match(HEADER_RE)
    if (header) {
      const stamp = parseStamp(header[1] ?? '')
      const rest = (header[2] ?? '').trim()
      const speaker = splitSpeaker(rest)
      if (speaker) {
        push(speaker.sender, speaker.text, stamp)
        pendingSender = null
        pendingTime = null
      } else if (rest) {
        push(rest, '', stamp)
        pendingSender = null
        pendingTime = null
      } else {
        pendingTime = stamp
      }
      continue
    }

    const speaker = splitSpeaker(line)
    if (speaker && (messages.length === 0 || pendingSender === null)) {
      push(speaker.sender, speaker.text, pendingTime)
      pendingTime = null
      continue
    }

    if (pendingSender !== null) {
      push(pendingSender, line, pendingTime)
      pendingSender = null
      pendingTime = null
      continue
    }

    const last = messages[messages.length - 1]
    if (last) {
      last.text = `${last.text} ${line}`.trim()
    }
  }

  // 时间全部缺失时，退化为「发送者：内容」逐行解析，至少保留说话人与正文。
  const stamps = messages.filter((message) => message.timestamp !== null).length
  if (stamps === 0) {
    const fallback: AnalysisSourceMessage[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const speaker = splitSpeaker(trimmed)
      if (speaker) {
        fallback.push(toMessage(fallback.length, speaker.sender, speaker.text, null))
      } else if (fallback.length > 0) {
        const last = fallback[fallback.length - 1] as AnalysisSourceMessage
        last.text = `${last.text} ${trimmed}`.trim()
      }
    }
    if (fallback.length > 0 && fallback.length !== messages.length) {
      warnings.push('文件没有识别到时间戳，已按「发送者：内容」逐行解析。')
      return { messages: fallback, warnings }
    }
    if (fallback.length > 0) return { messages: fallback, warnings }
  }

  return { messages, warnings }
}

interface RawUnknownRecord {
  [key: string]: unknown
}

function isRecord(value: unknown): value is RawUnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pickString(record: RawUnknownRecord, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number') return String(value)
  }
  return null
}

function pickTime(record: RawUnknownRecord): number | null {
  const value = pickString(record, ['timestamp', 'time', 'sentAt', 'sendTime', 'createTime', 'date'])
  if (!value) return null
  if (/^\d{10}$/.test(value)) return Number(value) * 1000
  if (/^\d{13}$/.test(value)) return Number(value)
  const parsed = parseStamp(value)
  if (parsed !== null) return parsed
  const fallback = new Date(value)
  return Number.isNaN(fallback.getTime()) ? null : fallback.getTime()
}

/** 从 JSON 结构里找出消息数组，容忍常见导出字段名。 */
function locateMessages(value: unknown, depth = 0): unknown[] | null {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((item) => isRecord(item)) ? value : null
  }
  if (!isRecord(value) || depth > 3) return null
  for (const key of ['messages', 'data', 'list', 'records', 'chat', 'items', 'conversation']) {
    const nested = value[key]
    if (Array.isArray(nested)) return nested as unknown[]
    const found = locateMessages(nested, depth + 1)
    if (found) return found
  }
  return null
}

export function parseJsonChat(text: string, jsonl = false): ParsedChatFile {
  const warnings: string[] = []
  const items: unknown[] = []
  if (jsonl) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        items.push(JSON.parse(line))
      } catch {
        warnings.push('部分 JSONL 行无法解析，已跳过。')
      }
    }
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { messages: [], warnings: ['文件不是合法 JSON。'] }
    }
    const located = locateMessages(parsed)
    if (!located) {
      // 单条消息对象也算合法输入。
      if (isRecord(parsed)) items.push(parsed)
      else return { messages: [], warnings: ['JSON 中找不到消息数组。'] }
    } else {
      items.push(...located)
    }
  }

  const messages: AnalysisSourceMessage[] = []
  for (const item of items) {
    if (!isRecord(item)) continue
    const sender =
      pickString(item, ['sender', 'senderName', 'from', 'nickname', 'name', 'speaker', 'author']) ??
      (item.isSelf === true ? '我' : '未知发送者')
    const body =
      pickString(item, ['content', 'text', 'message', 'msg', 'body']) ??
      pickString(item, ['translation', 'caption'])
    if (!body) continue
    messages.push(toMessage(messages.length, sender, body, pickTime(item)))
  }
  if (messages.length === 0) warnings.push('没有从文件中解析出带正文的消息。')
  return { messages, warnings }
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
}

export function parseChatFile(fileName: string, raw: string): ParsedChatFile {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.json')) return parseJsonChat(raw)
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return parseJsonChat(raw, true)
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return parseTxtChat(htmlToText(raw))
  if (lower.endsWith('.txt') || lower.endsWith('.log')) return parseTxtChat(raw)

  const trimmed = raw.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const asJson = parseJsonChat(raw)
    if (asJson.messages.length > 0) return asJson
  }
  if (/<html|<body|<div/i.test(trimmed)) return parseTxtChat(htmlToText(raw))
  return parseTxtChat(raw)
}

/** 文件指纹：同名同内容视为同一份文件，避免重复创建任务与重复计费。 */
export function fileFingerprint(fileName: string, messages: AnalysisSourceMessage[]): string {
  let hash = 5381
  const last = messages[messages.length - 1]
  const first = messages[0]
  const sample = `${fileName}|${messages.length}|${first?.text ?? ''}|${last?.text ?? ''}`
  for (let index = 0; index < sample.length; index += 1) {
    hash = ((hash << 5) + hash + sample.charCodeAt(index)) | 0
  }
  return `file:${fileName}:${messages.length}:${(hash >>> 0).toString(36)}`
}

/** 按时间排序；时间缺失的消息保持原始相对顺序。 */
export function sortByTime(messages: AnalysisSourceMessage[]): AnalysisSourceMessage[] {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const left = a.message.timestamp
      const right = b.message.timestamp
      if (left === null && right === null) return a.index - b.index
      if (left === null) return -1
      if (right === null) return 1
      return left - right || a.index - b.index
    })
    .map((item) => item.message)
}
