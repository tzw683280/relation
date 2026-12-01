import { beforeEach, describe, expect, it } from 'vitest'

import {
  clearThinkingLevelsForTests,
  getThinkingLevel,
  saveThinkingLevel,
} from '@/features/analysis/thinking-preference'

describe('思考档位记忆', () => {
  beforeEach(() => {
    clearThinkingLevelsForTests()
  })

  it('默认中档，且按用户隔离保存', () => {
    expect(getThinkingLevel('u1')).toBe('medium')
    saveThinkingLevel('u1', 'high')
    expect(getThinkingLevel('u1')).toBe('high')
    expect(getThinkingLevel('u2')).toBe('medium')
  })

  it('未登录时不写入也不读取个人档位', () => {
    saveThinkingLevel(null, 'low')
    expect(getThinkingLevel(null)).toBe('medium')
    expect(localStorage.getItem('relation.thinking-level.v1')).toBeNull()
  })

  it('忽略本地存储中的非法值', () => {
    localStorage.setItem('relation.thinking-level.v1', JSON.stringify({ u1: 'extreme' }))
    expect(getThinkingLevel('u1')).toBe('medium')
  })
})
