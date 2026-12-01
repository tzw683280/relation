import { afterEach, describe, expect, it } from 'vitest'

import { AppError, errorCodes } from '@/lib/errors'
import { logger, sanitizeFields, setLogSink, type LogRecord } from '@/lib/logging/logger'

function capture(): LogRecord[] {
  const records: LogRecord[] = []
  setLogSink((record) => records.push(record))
  return records
}

afterEach(() => {
  setLogSink(null)
})

describe('sanitizeFields', () => {
  it('脱敏敏感字段并丢弃未登记字段', () => {
    const fields = sanitizeFields({
      apiKey: 'sk-live-123456',
      messageText: '今晚见',
      route: '/import',
      count: 3,
      unknownField: 'x',
    })
    expect(fields).toEqual({
      apiKey: '[redacted]',
      messageText: '[redacted]',
      route: '/import',
      count: 3,
      unknownField: '[omitted]',
    })
  })

  it('即使字段名在白名单内，命中敏感词也强制脱敏', () => {
    expect(sanitizeFields({ promptText: '角色设定' })).toEqual({ promptText: '[redacted]' })
  })

  it('长字符串会被截断并标记', () => {
    const fields = sanitizeFields({ route: 'a'.repeat(200) })
    expect(fields?.route).toContain('[truncated]')
    expect(String(fields?.route).length).toBeLessThan(120)
  })

  it('空字段返回 undefined', () => {
    expect(sanitizeFields({})).toBeUndefined()
    expect(sanitizeFields(undefined)).toBeUndefined()
  })
})

describe('logger', () => {
  it('聊天正文与密钥不会进入日志', () => {
    const records = capture()
    logger.warn('import_preview', {
      apiKey: 'sk-live-123456',
      message: '明天上午十点见面',
      route: '/import',
    })
    expect(records).toHaveLength(1)
    const serialized = JSON.stringify(records[0])
    expect(serialized).not.toContain('sk-live')
    expect(serialized).not.toContain('明天上午十点')
    expect(records[0]?.fields?.route).toBe('/import')
  })

  it('事件名会被规范化为单行短标识', () => {
    const records = capture()
    logger.info('some event\nwith newline', { route: '/' })
    expect(records[0]?.event).toBe('some_event_with_newline')
  })

  it('记录异常时只保留错误码与可重试标记', () => {
    const records = capture()
    logger.exception(
      new AppError({ code: errorCodes.networkFailed, retryable: true, message: 'socket error' }),
      { requestId: 'req-9', durationMs: 120 },
    )
    expect(records[0]?.fields).toMatchObject({
      code: 'E_NETWORK_FAILED',
      retryable: true,
      requestId: 'req-9',
      durationMs: 120,
    })
    expect(JSON.stringify(records[0])).not.toContain('socket error')
  })
})
