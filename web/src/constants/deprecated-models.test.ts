import { describe, expect, it } from 'vitest'

import { filterSupportedModels, isDeprecatedModel } from '@/constants/deprecated-models'

describe('已下线模型清单', () => {
  it('DeepSeek 的 chat/reasoner 被识别为已下线', () => {
    expect(isDeprecatedModel('deepseek', 'deepseek-chat')).toBe(true)
    expect(isDeprecatedModel('deepseek', 'deepseek-reasoner')).toBe(true)
    // V3 系列已被 V4 取代，直连与百炼渠道都不再保留。
    expect(isDeprecatedModel('deepseek', 'deepseek-v3')).toBe(true)
    expect(isDeprecatedModel('deepseek', 'deepseek-v3.2')).toBe(true)
    expect(isDeprecatedModel('bailian', 'deepseek-v3.2')).toBe(true)
    expect(isDeprecatedModel('deepseek', 'deepseek-flash')).toBe(false)
    expect(isDeprecatedModel('deepseek', 'deepseek-v4-pro')).toBe(false)
    expect(isDeprecatedModel('bailian', 'deepseek-v4-pro')).toBe(false)
  })

  it('Kimi 的 moonshot-v1 系列与 kimi-latest 被识别为已下线', () => {
    for (const id of [
      'moonshot-v1-8k',
      'moonshot-v1-32k',
      'moonshot-v1-128k',
      'moonshot-v1-auto',
      'kimi-latest',
    ]) {
      expect(isDeprecatedModel('kimi', id)).toBe(true)
    }
    expect(isDeprecatedModel('kimi', 'kimi-k3')).toBe(false)
    expect(isDeprecatedModel('kimi', 'kimi-k2.6')).toBe(false)
  })

  it('按供应商隔离，不误伤其它供应商的同名模型', () => {
    expect(isDeprecatedModel('bailian', 'deepseek-chat')).toBe(false)
    expect(isDeprecatedModel('zhipu', 'moonshot-v1-8k')).toBe(false)
  })

  it('忽略大小写与首尾空白，空值不算已下线', () => {
    expect(isDeprecatedModel('deepseek', ' DeepSeek-Chat ')).toBe(true)
    expect(isDeprecatedModel('deepseek', '   ')).toBe(false)
  })

  it('过滤时去重、去空白并保留原始顺序', () => {
    const result = filterSupportedModels('kimi', [
      'kimi-k3',
      ' kimi-k2.6 ',
      'kimi-k3',
      'kimi-latest',
      'moonshot-v1-8k',
      '',
    ])
    expect(result).toEqual(['kimi-k3', 'kimi-k2.6'])
  })
})
