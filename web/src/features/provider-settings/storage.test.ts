import { beforeEach, describe, expect, it, vi } from 'vitest'

import { decryptString, encryptString, openSecretDb } from '@/lib/local-secrets'
import { mockSecrets, mockStoreState } from '@/test/mock-device-store'
import {
  clearProviderConfigsForTests,
  deleteProviderConfig,
  listProviderConfigSummaries,
  loadProviderConfig,
  readProviderConfigs,
  saveProviderConfig,
} from '@/features/provider-settings/storage'

vi.mock('@/lib/device-credentials', async () => {
  const helper = await import('@/test/mock-device-store')
  return helper.mockDeviceCredentialsModule()
})

const base = { providerId: 'deepseek' as const, apiKey: 'sk-demo-key-123', model: 'deepseek-flash' }

/** 直接写入一条旧版本的加密记录（含明文 Key）。 */
async function putLegacyRecord(apiKey: string): Promise<void> {
  const encrypted = await encryptString(
    JSON.stringify({
      apiKey,
      model: 'deepseek-chat',
      models: ['deepseek-chat'],
      featureDefaults: {},
    }),
  )
  const db = await openSecretDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('providerConfigs', 'readwrite')
    tx.objectStore('providerConfigs').put({
      providerId: 'deepseek',
      updatedAt: new Date().toISOString(),
      iv: encrypted.iv,
      cipher: encrypted.data,
    })
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('写入旧记录失败'))
  })
}

async function readLegacyPlain(): Promise<string> {
  const db = await openSecretDb()
  const record = await new Promise<{ iv: string; cipher: string }>((resolve, reject) => {
    const tx = db.transaction('providerConfigs', 'readonly')
    const request = tx.objectStore('providerConfigs').get('deepseek')
    request.onsuccess = () => resolve(request.result as { iv: string; cipher: string })
    request.onerror = () => reject(request.error ?? new Error('读取旧记录失败'))
  })
  return decryptString({ iv: record.iv, data: record.cipher })
}

describe('供应商配置存储（Credential Manager）', () => {
  beforeEach(async () => {
    mockSecrets.clear()
    mockStoreState.failSet = false
    mockStoreState.failGet = false
    await clearProviderConfigsForTests()
  })

  it('Key 写入凭据管理器，模型配置可读回', async () => {
    await saveProviderConfig(base)

    expect(mockSecrets.get('Relation/provider/deepseek')).toBe(base.apiKey)
    const config = await loadProviderConfig('deepseek')
    expect(config).toMatchObject({ apiKey: base.apiKey, model: base.model })

    const summaries = await listProviderConfigSummaries()
    expect(summaries.deepseek).toMatchObject({
      model: base.model,
      hasKey: true,
      keyStorage: 'credential-manager',
    })
    expect(JSON.stringify(summaries)).not.toContain(base.apiKey)
  })

  it('修改 Key 会覆盖凭据管理器中的旧值', async () => {
    await saveProviderConfig(base)
    await saveProviderConfig({ ...base, apiKey: 'sk-replaced-key-456', model: 'deepseek-v4-pro' })

    expect(mockSecrets.get('Relation/provider/deepseek')).toBe('sk-replaced-key-456')
    const config = await loadProviderConfig('deepseek')
    expect(config?.apiKey).toBe('sk-replaced-key-456')
    expect(config?.model).toBe('deepseek-v4-pro')
  })

  it('删除配置会同时删除凭据管理器中的 Key', async () => {
    await saveProviderConfig(base)
    await deleteProviderConfig('deepseek')

    expect(mockSecrets.has('Relation/provider/deepseek')).toBe(false)
    expect(await loadProviderConfig('deepseek')).toBeNull()
    expect(await listProviderConfigSummaries()).toEqual({})
  })

  it('拒绝过短的 Key 并给出直接原因', async () => {
    await expect(saveProviderConfig({ ...base, apiKey: 'short' })).rejects.toThrow(
      'API Key 至少 8 个字符',
    )
  })

  it('拒绝空白模型名', async () => {
    await expect(saveProviderConfig({ ...base, model: '   ' })).rejects.toThrow('请填写模型名称')
  })

  it('旧记录中的 Key 迁移到凭据管理器，并清理旧副本', async () => {
    await putLegacyRecord('sk-legacy-key-789')

    const config = await loadProviderConfig('deepseek')
    expect(config?.apiKey).toBe('')
    expect(mockSecrets.get('Relation/provider/deepseek')).toBe('sk-legacy-key-789')

    const plain = await readLegacyPlain()
    expect(plain).not.toContain('sk-legacy-key-789')
    // 历史记录里的旧模型名保留在本地（不破坏旧数据），但不会进入可选模型列表。
    expect(plain).toContain('deepseek-chat')
    expect(config?.models ?? []).not.toContain('deepseek-chat')
    expect(config?.model).toBe('')
  })

  it('只提交已下线模型时保存失败，不会写入配置', async () => {
    await expect(
      saveProviderConfig({
        ...base,
        model: 'deepseek-chat',
        models: ['deepseek-chat', 'deepseek-reasoner'],
      }),
    ).rejects.toThrow('所选模型已下线，请选择当前受支持的模型')

    expect(mockSecrets.has('Relation/provider/deepseek')).toBe(false)
    expect(await loadProviderConfig('deepseek')).toBeNull()
  })

  it('已下线模型不会成为功能默认模型', async () => {
    const summary = await saveProviderConfig({
      ...base,
      models: ['deepseek-flash', 'deepseek-v4-pro'],
      featureDefaults: { analysis: 'deepseek-chat', advisor: 'deepseek-v4-pro' },
    })

    expect(summary.featureDefaults).toEqual({ advisor: 'deepseek-v4-pro' })
    const config = await loadProviderConfig('deepseek')
    expect(config?.featureDefaults).toEqual({ advisor: 'deepseek-v4-pro' })
  })

  it('迁移失败时保留旧 Key，并标记为待迁移而不是丢失', async () => {
    await putLegacyRecord('sk-legacy-key-abc')
    mockStoreState.failSet = true

    const config = await loadProviderConfig('deepseek')
    expect(config?.apiKey).toBe('sk-legacy-key-abc')

    const summaries = await listProviderConfigSummaries()
    expect(summaries.deepseek?.keyStorage).toBe('legacy-indexeddb')

    // 旧副本仍在，未被静默删除
    expect(await readLegacyPlain()).toContain('sk-legacy-key-abc')
  })

  it('凭据管理器不可用时保存直接失败，不写入旧存储', async () => {
    mockStoreState.failSet = true
    await expect(saveProviderConfig(base)).rejects.toThrow('无法访问 Windows 凭据管理器')
    expect(await loadProviderConfig('deepseek')).toBeNull()
  })

  it('凭据读取失败时明确报告存储问题，不伪装成未配置', async () => {
    await saveProviderConfig(base)
    mockStoreState.failGet = true

    await expect(loadProviderConfig('deepseek')).rejects.toThrow(
      '无法读取本机凭据管理器中的 API Key',
    )

    const result = await readProviderConfigs()
    expect(result.summaries.deepseek).toBeUndefined()
    expect(result.unreadable).toEqual(['deepseek'])
  })

  it('凭据仍在但当前地址没有本地配置时，标记为 origin 不匹配而非 Key 损坏', async () => {
    mockSecrets.set('Relation/provider/deepseek', 'sk-exists-in-credential-manager')

    const result = await readProviderConfigs()
    expect(result.summaries.deepseek).toBeUndefined()
    expect(result.orphaned).toContain('deepseek')
    expect(result.unreadable).not.toContain('deepseek')
  })

  it('删除后可以重新录入，且不同供应商的 Key 不会串用', async () => {
    await saveProviderConfig(base)
    await saveProviderConfig({
      providerId: 'kimi',
      apiKey: 'sk-kimi-key-777',
      model: 'kimi-k3',
    })
    await deleteProviderConfig('deepseek')

    expect(await loadProviderConfig('deepseek')).toBeNull()
    expect((await loadProviderConfig('kimi'))?.apiKey).toBe('sk-kimi-key-777')

    await saveProviderConfig(base)
    expect((await loadProviderConfig('deepseek'))?.apiKey).toBe(base.apiKey)
    expect(mockSecrets.get('Relation/provider/kimi')).toBe('sk-kimi-key-777')
  })

  it('删除失败会报错并保留原配置，不会假装删除成功', async () => {
    await saveProviderConfig(base)
    mockStoreState.failSet = true

    await expect(deleteProviderConfig('deepseek')).rejects.toThrow('无法访问 Windows 凭据管理器')

    mockStoreState.failSet = false
    expect((await loadProviderConfig('deepseek'))?.apiKey).toBe(base.apiKey)
  })
})
