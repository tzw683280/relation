type Level = 'debug' | 'info' | 'warn' | 'error'

const SENSITIVE_KEY =
  /password|passwd|pwd|secret|token|api_?key|authorization|cookie|credential|content|text|body|message/i

/**
 * 文本脱敏规则：键名过滤只能拦住结构化字段，错误信息与第三方返回里的
 * 账号、路径、令牌需要按内容再兜底一次。
 */
const TEXT_RULES: ReadonlyArray<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, '[redacted]'],
  [/\bqq:\d{4,}:/gi, 'qq:[redacted]:'],
  [/\bwxid_[A-Za-z0-9_-]{4,}\b/gi, '[wxid]'],
  // 完整本地路径：盘符 + 反斜杠；中间目录允许空格，最后一段遇到空白即停止。
  [/[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n\s]*/g, '[path]'],
  // QQ 号与其它长数字串；时间戳、端口、ID 一并折叠，避免间接定位。
  [/\b\d{5,}\b/g, '[number]'],
]

/** 对一段文本做内容级脱敏。 */
export function redactText(value: string): string {
  let text = value
  for (const [pattern, replacement] of TEXT_RULES) {
    text = text.replace(pattern, replacement)
  }
  return text
}

/** 递归脱敏：命中敏感键名或敏感内容的字符串替换为占位符，避免密码/令牌/聊天内容进入日志。 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[redacted]'
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1))
  if (typeof value === 'string') return redactText(value)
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
    message: redactText(message),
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
