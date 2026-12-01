type Level = 'debug' | 'info' | 'warn' | 'error'

const SENSITIVE_KEY =
  /password|passwd|pwd|secret|token|api_?key|authorization|cookie|credential|content|text|body|message/i

/** 递归脱敏：命中敏感键名的值一律替换为 [redacted]，避免密码/令牌/聊天内容进入日志。 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[redacted]'
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redact(v, depth + 1)
    }
    return out
  }
  return value
}

function emit(level: Level, message: string, meta?: unknown) {
  // 测试与静默环境下不输出，避免污染测试结果。
  if (process.env.NODE_ENV === 'test') return
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    message,
  }
  if (meta !== undefined) entry.meta = redact(meta)
  const line = JSON.stringify(entry)
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

export const logger = {
  debug: (message: string, meta?: unknown) => emit('debug', message, meta),
  info: (message: string, meta?: unknown) => emit('info', message, meta),
  warn: (message: string, meta?: unknown) => emit('warn', message, meta),
  error: (message: string, meta?: unknown) => emit('error', message, meta),
} as const
