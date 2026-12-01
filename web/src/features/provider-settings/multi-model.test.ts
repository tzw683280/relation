﻿import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/device-credentials', async () => {
  const helper = await import('@/test/mock-device-store')
  return helper.mockDeviceCredentialsModule()
})

import {
  clearProviderConfigsForTests,
  deleteProviderConfig,
  listProviderConfigSummaries,
  loadProviderConfig,
  resolveFeatureSelection,
  saveProviderConfig,
  setFeatureDefault,
  type FeatureDefaults,
} from '@/features/provider-settings/storage'

async function seedDeepSeek(
  models: string[],
  model: string,
  featureDefaults?: FeatureDefaults,
) {
  return saveProviderConfig({
    providerId: 'deepseek',
    apiKey: 'sk-deep-key-123',
    model,
    models,
    featureDefaults,
  })
}

describe('多模型配置存储', () => {
  beforeEach(async () => {
    await clearProviderConfigsForTests()
  })

  it('一个 Key 保存多个模型并去重，默认模型可切换', async () => {
    await seedDeepSeek(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-flash'], 'deepseek-flash')
    const config = await loadProviderConfig('deepseek')
    expect(config?.models).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(config?.model).toBe('deepseek-flash')

    await saveProviderConfig({
      providerId: 'deepseek',
      apiKey: 'sk-deep-key-123',
      model: 'deepseek-v4-pro',
      models: ['deepseek-flash', 'deepseek-v4-pro'],
    })
    const switched = await loadProviderConfig('deepseek')
    expect(switched?.model).toBe('deepseek-v4-pro')
    expect(switched?.apiKey).toBe('sk-deep-key-123')
  })

  it('旧版单模型配置可读取，并回填模型列表', async () => {
    await saveProviderConfig({
      providerId: 'kimi',
      apiKey: 'sk-kimi-key-123',
      model: 'kimi-k3',
    })
    const config = await loadProviderConfig('kimi')
    expect(config?.model).toBe('kimi-k3')
    expect(config?.models).toEqual(['kimi-k3'])
  })

  it('不同供应商的 Key 与模型相互隔离', async () => {
    await seedDeepSeek(['deepseek-flash'], 'deepseek-flash')
    await saveProviderConfig({
      providerId: 'kimi',
      apiKey: 'sk-kimi-key-123',
      model: 'kimi-k3',
      models: ['kimi-k3', 'kimi-k2.5'],
    })

    expect((await loadProviderConfig('deepseek'))?.apiKey).toBe('sk-deep-key-123')
    expect((await loadProviderConfig('kimi'))?.apiKey).toBe('sk-kimi-key-123')

    await deleteProviderConfig('deepseek')
    expect(await loadProviderConfig('deepseek')).toBeNull()
    expect((await loadProviderConfig('kimi'))?.models).toEqual(['kimi-k3', 'kimi-k2.5'])
  })

  it('功能默认模型：显式配置优先，否则回退第一个已配置供应商', async () => {
    await seedDeepSeek(['deepseek-flash', 'deepseek-v4-pro'], 'deepseek-v4-pro')
    expect(await resolveFeatureSelection('analysis')).toEqual({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
    })

    await saveProviderConfig({
      providerId: 'kimi',
      apiKey: 'sk-kimi-key-123',
      model: 'kimi-k3',
      models: ['kimi-k3', 'kimi-k2.5'],
      featureDefaults: { advisor: 'kimi-k3' },
    })

    expect(await resolveFeatureSelection('advisor')).toEqual({
      providerId: 'kimi',
      model: 'kimi-k3',
    })
    // 未指定分析功能，仍回退到第一个已配置供应商。
    expect(await resolveFeatureSelection('analysis')).toEqual({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
    })
  })

  it('设置功能默认模型不会破坏 Key 与模型列表', async () => {
    await seedDeepSeek(['deepseek-flash', 'deepseek-v4-pro'], 'deepseek-flash')
    await setFeatureDefault('analysis', { providerId: 'deepseek', model: 'deepseek-v4-pro' })

    const config = await loadProviderConfig('deepseek')
    expect(config?.apiKey).toBe('sk-deep-key-123')
    expect(config?.models).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(config?.featureDefaults?.analysis).toBe('deepseek-v4-pro')

    const summaries = await listProviderConfigSummaries()
    expect(summaries.deepseek?.model).toBe('deepseek-flash')
  })

  it('拒绝空模型列表与无效 Key', async () => {
    await expect(
      saveProviderConfig({ providerId: 'deepseek', apiKey: 'sk-deep-key-123', model: '   ' }),
    ).rejects.toThrow('请填写模型名称')
    await expect(
      saveProviderConfig({ providerId: 'deepseek', apiKey: 'short', model: 'deepseek-flash' }),
    ).rejects.toThrow('API Key 至少 8 个字符')
  })
})

