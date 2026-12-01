/**
 * 脱敏日志。
 * 原则：日志只允许出现白名单字段（路由、错误码、耗时、标识符等），
 * 任何聊天正文、密钥、提示词、姓名、联系方式一律不记录。
 * 生产环境只输出 warn / error，避免把诊断信息留成长期驻留数据。
 */
import { toAppError } from '@/lib/errors'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type LogFields = Record<string, unknown>

/** 允许写入日志的字段名。新增字段前请确认不含个人数据。 */
const ALLOWED_FIELDS = new Set([
  'route',
  'requestId',
  'code',
  'operation',
  'store',
  'providerId',
  'modelId',
  'status',
  'durationMs',
  'count',
  'phase',
  'jobId',
  'bytes',
  'version',
  'attempt',
  'retryable',
  'kind',
  'format',
  'step',
])

/** 即使字段名被白名单收录，命中敏感词也强制脱敏。 */
const SENSITIVE_FIELD_PATTERN =
  /(key|token|secret|password|passphrase|content|text|message|body|prompt|payload|phone|email|name|address|url|path)/i

const MAX_STRING_LENGTH = 80

export type SanitizedFields = Record<string, string | number | boolean>

export interface LogRecord {
  readonly level: LogLevel
  readonly event: string
  readonly time: string
  readonly fields?: SanitizedFields
}

export type LogSink = (record: LogRecord) => void

function summarize(value: unknown): string | number | boolean {
  if (typeof value === 'number' || typeof value === 'boolean') return value
  const text = typeof value === 'string' ? value : String(value)
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return singleLine.length > MAX_STRING_LENGTH
    ? `${singleLine.slice(0, MAX_STRING_LENGTH)}…[truncated]`
    : singleLine
}

/** 白名单 + 敏感词双重过滤；未登记字段直接丢弃。 */
export function sanitizeFields(fields: LogFields | undefined): SanitizedFields | undefined {
  if (!fields) return undefined
  const output: SanitizedFields = {}
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_FIELD_PATTERN.test(key)) {
      output[key] = '[redacted]'
      continue
    }
    if (!ALLOWED_FIELDS.has(key)) {
      output[key] = '[omitted]'
      continue
    }
    if (value === null || value === undefined) continue
    output[key] = summarize(value)
  }
  return Object.keys(output).length > 0 ? output : undefined
}

function sanitizeEvent(event: string): string {
  const singleLine = event.replace(/\s+/g, '_').trim()
  return singleLine.length > 40 ? singleLine.slice(0, 40) : singleLine
}

const isProduction = import.meta.env.PROD

const consoleSink: LogSink = (record) => {
  const payload = record.fields ? [record.fields] : []
  if (record.level === 'error') {
    console.error(`[${record.event}]`, ...payload)
  } else if (record.level === 'warn') {
    console.warn(`[${record.event}]`, ...payload)
  } else {
    console.info(`[${record.event}]`, ...payload)
  }
}

const silentSink: LogSink = () => {}

let activeSink: LogSink = isProduction ? silentSink : consoleSink

/** 仅用于测试或未来接入本地诊断面板。 */
export function setLogSink(next: LogSink | null): void {
  if (next) {
    activeSink = next
    return
  }
  activeSink = isProduction ? silentSink : consoleSink
}

function emit(level: LogLevel, event: string, fields?: LogFields): void {
  if (isProduction && (level === 'debug' || level === 'info')) return
  const record: LogRecord = {
    level,
    event: sanitizeEvent(event),
    time: new Date().toISOString(),
    fields: sanitizeFields(fields),
  }
  activeSink(record)
}

export const logger = {
  debug(event: string, fields?: LogFields): void {
    emit('debug', event, fields)
  },
  info(event: string, fields?: LogFields): void {
    emit('info', event, fields)
  },
  warn(event: string, fields?: LogFields): void {
    emit('warn', event, fields)
  },
  error(event: string, fields?: LogFields): void {
    emit('error', event, fields)
  },
  /** 记录错误时只保留错误码与可重试标记，不带 message / stack。 */
  exception(error: unknown, fields?: LogFields): void {
    const appError = toAppError(error)
    emit('error', 'app_error', {
      ...fields,
      code: appError.code,
      retryable: appError.retryable,
    })
  },
}
