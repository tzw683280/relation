import { describe, expect, it } from 'vitest'

import { parseEnv } from '@/lib/env'

describe('parseEnv', () => {
  it('缺省时关闭演示模式并使用默认产品名', () => {
    expect(parseEnv({})).toEqual({
      demoMode: false,
      appName: 'RELATION',
      apiBaseUrl: 'http://localhost:3000',
    })
  })

  it('可以显式开启演示模式', () => {
    expect(parseEnv({ VITE_DEMO_MODE: 'true' })).toMatchObject({ demoMode: true })
  })

  it('显式关闭演示模式', () => {
    expect(parseEnv({ VITE_DEMO_MODE: 'false' })).toMatchObject({ demoMode: false })
  })

  it('产品名会去除首尾空格', () => {
    expect(parseEnv({ VITE_APP_NAME: '  关系档案  ' }).appName).toBe('关系档案')
  })

  it('非法布尔值会阻止启动', () => {
    expect(() => parseEnv({ VITE_DEMO_MODE: 'yes' })).toThrow(/环境变量校验失败/)
  })

  it('空白产品名会阻止启动', () => {
    expect(() => parseEnv({ VITE_APP_NAME: '   ' })).toThrow(/环境变量校验失败/)
  })
})
