import { describe, expect, it } from 'vitest'

import {
  distillFocus,
  focusKeyOf,
  focusPromptBlock,
  focusReadingNote,
  isFocusEmpty,
  normalizeFocusInput,
} from './focus'

describe('本次重点分析提炼', () => {
  it('不填写时返回空，直接使用默认分析框架', () => {
    expect(isFocusEmpty({ text: '   ', presets: [] })).toBe(true)
    expect(distillFocus({ text: '', presets: [] })).toBeNull()
    expect(focusKeyOf({ text: '', presets: [] })).toBe('')
  })

  it('保留用户原话并提炼核心问题、对象与时间范围', () => {
    const brief = distillFocus({
      text: '对方最近三个月是不是在疏远我？原因是什么？\n我接下来该怎么沟通',
      presets: ['distance'],
    })
    expect(brief).not.toBeNull()
    expect(brief?.raw).toContain('疏远我')
    expect(brief?.questions.length).toBeGreaterThan(0)
    expect(brief?.targets).toContain('对方')
    expect(brief?.timeRange).toBe('最近三个月')
    expect(brief?.overlaps).toContain('关系发展阶段')
  })

  it('压缩超长输入，不改变原意且不无限占用上下文', () => {
    const long = '问题'.repeat(2000)
    const brief = distillFocus({ text: long, presets: [] })
    expect(brief?.raw.length).toBeLessThanOrEqual(1200)
    expect(normalizeFocusInput({ text: long, presets: ['unknown'] }).presets).toEqual([])
  })

  it('不同重点生成不同指纹，相同重点保持一致', () => {
    const a = focusKeyOf({ text: '他是不是不喜欢我了', presets: [] })
    const b = focusKeyOf({ text: '他是不是不喜欢我了', presets: [] })
    const c = focusKeyOf({ text: '我们最近为什么总是吵架', presets: ['conflicts'] })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
  })

  it('注入报告阶段的提示块包含优先级所需的全部要素', () => {
    const brief = distillFocus({ text: '对方是不是已经不喜欢我了', presets: ['emotion_needs'] })
    const block = focusPromptBlock(brief!)
    expect(block).toContain('用户本次重点分析（第一优先级）')
    expect(block).toContain('用户原话')
    expect(block).toContain('需要验证的证据')
    expect(focusReadingNote(brief).join('\n')).toContain('不要提前下结论')
  })
})
