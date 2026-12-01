import { describe, expect, it } from 'vitest'

import { isAppError } from '@/lib/errors'
import { decryptString, encryptString } from '@/lib/local-secrets'

describe('本地加密存储', () => {
  it('加密后可解密还原原文', async () => {
    const payload = await encryptString('sk-demo-123456')
    expect(payload.data).not.toContain('sk-demo-123456')
    expect(await decryptString(payload)).toBe('sk-demo-123456')
  })

  it('相同明文使用不同 IV，密文不同', async () => {
    const first = await encryptString('same')
    const second = await encryptString('same')
    expect(first.iv).not.toBe(second.iv)
    expect(first.data).not.toBe(second.data)
  })

  it('密文被篡改时抛出可识别的加密错误', async () => {
    const payload = await encryptString('secret')
    const tampered = { ...payload, data: `${payload.data.slice(0, -4)}AAAA` }
    await expect(decryptString(tampered)).rejects.toSatisfy(
      (error: unknown) => isAppError(error) && error.code === 'E_CRYPTO_FAILED',
    )
  })
})
