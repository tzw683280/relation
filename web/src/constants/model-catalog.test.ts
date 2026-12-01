import { describe, expect, it } from 'vitest'

import {
  allLocalModels,
  localModels,
  looksLikeVisionModel,
  mergeConfiguredModels,
  mergeDiscoveredModels,
  splitByModality,
} from '@/constants/model-catalog'

describe('模型元数据清单', () => {
  it('包含需求中列出的候选模型，且 modelId 不等于展示名', () => {
    const ids = new Set(allLocalModels().map((model) => model.modelId))
    for (const id of [
      'deepseek-flash',
      'deepseek-v4-pro',
      'glm-5.3',
      'glm-4.7',
      'glm-4.7-flash',
      'glm-4.6',
      'kimi-k3.1-pro',
      'kimi-k2.5',
      'qwen4-max',
      'qwen3.7-plus',
      'qwen3.8-flash',
    ]) {
      expect(ids.has(id)).toBe(true)
    }
    const flash = localModels('deepseek').find((model) => model.modelId === 'deepseek-flash')
    expect(flash?.displayName).not.toBe(flash?.modelId)
    expect(flash?.source).toBe('local')
  })

  it('GLM-4.7-Flash 使用官方模型 ID 并标记免费，GLM-4.7 不标记免费', () => {
    const zhipu = localModels('zhipu')
    const freeFlash = zhipu.find((model) => model.modelId === 'glm-4.7-flash')
    expect(freeFlash?.displayName).toBe('GLM-4.7-Flash')
    expect(freeFlash?.contextWindow).toBe(200_000)
    expect(freeFlash?.supportsThinking).toBe(true)
    expect(freeFlash?.isFree).toBe(true)

    const paid = zhipu.find((model) => model.modelId === 'glm-4.7')
    expect(paid?.isFree).toBeUndefined()
    expect(zhipu.filter((model) => model.modelId === 'glm-4.7')).toHaveLength(1)
  })

  it('本地清单不把视觉模型混入普通文本列表', () => {
    for (const provider of ['deepseek', 'zhipu', 'kimi', 'bailian'] as const) {
      for (const model of localModels(provider)) {
        expect(model.inputModalities).toEqual(['text'])
      }
    }
  })

  it('官方列表只补充发现的模型，内置模型不会因账号未返回而被禁用', () => {
    const merged = mergeDiscoveredModels('deepseek', ['deepseek-flash', 'deepseek-vl'])

    const flash = merged.find((model) => model.modelId === 'deepseek-flash')
    expect(flash).toBeTruthy()
    // 当前账号列表中没有返回的模型仍然保留。
    expect(merged.find((model) => model.modelId === 'deepseek-v4-pro')).toBeTruthy()

    // 已下线的旧模型不再出现在合并结果里，不能作为新任务的可选项。
    expect(merged.find((model) => model.modelId === 'deepseek-chat')).toBeUndefined()

    const vision = merged.find((model) => model.modelId === 'deepseek-vl')
    expect(vision?.inputModalities).toContain('image')
    expect(splitByModality(merged).vision.map((model) => model.modelId)).toEqual(['deepseek-vl'])
  })

  it('未知模型 ID 使用通用描述但保留真实 modelId', () => {
    const merged = mergeDiscoveredModels('kimi', ['kimi-k9-experimental'])
    const model = merged.find((item) => item.modelId === 'kimi-k9-experimental')
    expect(model?.displayName).toBe('kimi-k9-experimental')
    expect(model?.source).toBe('official')
  })

  it('用户自定义模型并入清单时保留真实 ID', () => {
    const merged = mergeConfiguredModels('zhipu', localModels('zhipu'), ['glm-custom-1'])
    const custom = merged.find((model) => model.modelId === 'glm-custom-1')
    expect(custom?.displayName).toBe('glm-custom-1')
    expect(custom?.source).toBe('local')
  })

  it('历史配置中的已下线模型不会并入清单', () => {
    const merged = mergeConfiguredModels('deepseek', localModels('deepseek'), [
      'deepseek-chat',
      'deepseek-reasoner',
      'deepseek-flash',
    ])
    const ids = merged.map((model) => model.modelId)
    expect(ids).not.toContain('deepseek-chat')
    expect(ids).not.toContain('deepseek-reasoner')
    expect(ids).toContain('deepseek-flash')
  })

  it('视觉模型识别规则覆盖常见命名', () => {
    expect(looksLikeVisionModel('glm-4v')).toBe(true)
    expect(looksLikeVisionModel('qwen-vl-max')).toBe(true)
    expect(looksLikeVisionModel('deepseek-v4-pro')).toBe(false)
    expect(looksLikeVisionModel('kimi-k3')).toBe(false)
  })
})
