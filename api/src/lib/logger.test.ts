import { describe, expect, it } from 'vitest'

import { redact, redactText } from './logger.js'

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

  it('按内容脱敏 QQ 号、wxid、路径、令牌与长数字串', () => {
    const text = redactText(
      'qq:12345678: 失败 C:\\Users\\alice\\Relation\\data 保存 Bearer abc.def sk-live123456 wxid_ab12cd34 uin 123456789',
    )
    expect(text).not.toContain('12345678')
    expect(text).not.toContain('C:\\Users')
    expect(text).not.toContain('Bearer abc.def')
    expect(text).not.toContain('sk-live123456')
    expect(text).not.toContain('wxid_ab12cd34')
    expect(text).not.toContain('123456789')
    expect(text).toContain('[path]')
    expect(text).toContain('[wxid]')
    expect(text).toContain('[number]')
  })
})
