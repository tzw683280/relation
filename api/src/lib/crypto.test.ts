import { describe, expect, it } from 'vitest'

import { generateToken, hashPassword, hashToken, verifyPassword } from './crypto.js'

describe('密码哈希', () => {
  it('能哈希并通过校验', async () => {
    const stored = await hashPassword('a-strong-password')
    expect(stored).not.toContain('a-strong-password')
    expect(await verifyPassword('a-strong-password', stored)).toBe(true)
  })

  it('错误密码校验失败', async () => {
    const stored = await hashPassword('correct-horse')
    expect(await verifyPassword('wrong-password', stored)).toBe(false)
  })

  it('相同密码两次哈希结果不同（随机盐）', async () => {
    const a = await hashPassword('same-password')
    const b = await hashPassword('same-password')
    expect(a).not.toBe(b)
  })

  it('畸形存储串返回 false', async () => {
    expect(await verifyPassword('x', 'not-a-valid-format')).toBe(false)
  })
})

describe('令牌', () => {
  it('原始令牌不落库，只存哈希且可复算', () => {
    const token = generateToken()
    expect(token.length).toBeGreaterThanOrEqual(40)
    expect(hashToken(token)).toBe(hashToken(token))
    expect(hashToken(token)).not.toBe(token)
  })

  it('不同令牌哈希不同', () => {
    expect(hashToken(generateToken())).not.toBe(hashToken(generateToken()))
  })
})
