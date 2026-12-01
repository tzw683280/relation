import { afterEach, describe, expect, it } from 'vitest'

import { credentialKeys, getDeviceCredentialStore } from '@/lib/device-credentials'

const store = getDeviceCredentialStore()

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

describe('设备级凭据存储边界', () => {
  it('未登录 / 引擎不可用时如实报告不可用', async () => {
    expect(await store.isAvailable()).toBe(false)
    // 读取也明确失败，避免把「读不到」误当成「没有配置」。
    await expect(store.get(credentialKeys.providerApiKey('deepseek'))).rejects.toMatchObject({
      code: 'E_STORAGE_UNAVAILABLE',
    })
  })

  it('未登录时写入直接失败，不回退到普通 Web Storage', async () => {
    await expect(
      store.set(credentialKeys.providerApiKey('deepseek'), 'sk-test-only'),
    ).rejects.toMatchObject({ code: 'E_AUTH_REQUIRED' })
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
    expect(JSON.stringify(localStorage)).not.toContain('sk-test-only')
  })

  it('凭据键名带命名空间，便于按供应商隔离', () => {
    expect(credentialKeys.providerApiKey('deepseek')).toBe('Relation/provider/deepseek')
    expect(credentialKeys.providerApiKey('kimi')).not.toBe(
      credentialKeys.providerApiKey('deepseek'),
    )
  })
})
