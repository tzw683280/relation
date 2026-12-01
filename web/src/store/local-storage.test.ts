import { afterEach, describe, expect, it } from 'vitest'

import { resetRelationDatabaseForTests } from '@/lib/db'
import { decryptBytesRaw, encryptBytes, utf8 } from '@/lib/vault/crypto'
import { clearSession, getSession } from '@/lib/vault/keys'
import { ensureVault, getVaultSummary } from '@/lib/vault/vault'
import { useVaultStore } from '@/store/useVaultStore'

afterEach(async () => {
  clearSession('test-reset')
  useVaultStore.setState({ status: 'loading', summary: null, errorMessage: null })
  await resetRelationDatabaseForTests()
})

describe('设备密钥本地存储', () => {
  it('首次初始化自动生成密钥并建立会话，无需密码', async () => {
    await useVaultStore.getState().initialize()
    expect(useVaultStore.getState().status).toBe('ready')
    expect(getSession()).not.toBeNull()
    const summary = await getVaultSummary()
    expect(summary?.keyVersion).toBe(1)
  })

  it('重复初始化幂等，旧数据仍可用同一密钥解密', async () => {
    await ensureVault()
    const first = getSession()
    expect(first).not.toBeNull()
    const aad = utf8('test:aad')
    const cipher = await encryptBytes(first!.dek, utf8('本地数据'), aad, 1)

    // 模拟刷新页面后重新装载设备密钥
    clearSession('reload')
    await ensureVault()
    const second = getSession()
    expect(second).not.toBeNull()

    const plain = await decryptBytesRaw(second!.dek, cipher, aad)
    expect(new TextDecoder().decode(plain)).toBe('本地数据')
  })

  it('清空数据后重新初始化会生成新密钥', async () => {
    await ensureVault()
    const before = getSession()?.dek
    await resetRelationDatabaseForTests()
    clearSession('after-clear')
    expect(getSession()).toBeNull()
    await ensureVault()
    const after = getSession()?.dek
    expect(after).not.toBe(before)
  })
})
