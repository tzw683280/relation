import { describe, expect, it } from 'vitest'

import {
  metaForPath,
  mobileMoreNav,
  mobilePrimaryNav,
  navItems,
  routeMeta,
  routes,
} from '@/constants/navigation'

const requiredRoutes = [
  routes.workbench,
  routes.import,
  routes.contacts,
  routes.todos,
  routes.analysis,
  routes.advisor,
  routes.models,
  routes.data,
]

describe('导航配置', () => {
  it('包含 8 个主入口且路径唯一', () => {
    expect(navItems).toHaveLength(8)
    expect(new Set(navItems.map((item) => item.to)).size).toBe(8)
    expect(navItems.map((item) => item.to).sort()).toEqual([...requiredRoutes].sort())
    // 帮助与隐私不再占用独立导航入口。
    expect(navItems.map((item) => item.label)).not.toContain('帮助')
    expect(navItems.map((item) => item.label)).not.toContain('隐私与数据')
  })

  it('每个主入口都有页面标题元数据', () => {
    for (const path of requiredRoutes) {
      expect(routeMeta[path]?.title).toBeTruthy()
    }
  })

  it('移动端底部导航为 5 个主入口 + 更多', () => {
    expect(mobilePrimaryNav).toHaveLength(5)
    expect(mobileMoreNav).toHaveLength(3)
    expect(mobilePrimaryNav.length + mobileMoreNav.length).toBe(navItems.length)
  })

  it('联系人详情页有独立标题', () => {
    expect(metaForPath(routes.contactDetail('demo-lin')).title).toBe('联系人详情')
    expect(metaForPath('/unknown-page').title).toBe('页面')
  })
})
