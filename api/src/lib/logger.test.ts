import { describe, expect, it } from 'vitest'

import { redact } from './logger.js'

describe('日志脱敏', () => {
  it('脱敏密码、令牌、密钥、内容类键', () => {
    const out = redact({
      password: 'secret123',
      apiKey: 'sk-abc',
      authorization: 'Bearer xyz',
      content: '你好，这是聊天内容',
      username: 'alice',
    }) as Record<string, unknown>
    expect(out.password).toBe('[redacted]')
    expect(out.apiKey).toBe('[redacted]')
    expect(out.authorization).toBe('[redacted]')
    expect(out.content).toBe('[redacted]')
    expect(out.username).toBe('alice')
  })

  it('递归脱敏嵌套对象', () => {
    const out = redact({ meta: { token: 'abc' } }) as Record<string, unknown>
    expect((out.meta as Record<string, unknown>).token).toBe('[redacted]')
  })

  it('数组内元素同样脱敏', () => {
    const out = redact([{ password: 'p' }]) as unknown[]
    expect((out[0] as Record<string, unknown>).password).toBe('[redacted]')
  })

  it('保留普通标量与空值', () => {
    expect(redact(42)).toBe(42)
    expect(redact(null)).toBe(null)
    expect(redact('hello')).toBe('hello')
  })
})
