import { describe, expect, it } from 'vitest'

import {
  metaForPath,
  mobileMoreNav,
  mobilePrimaryNav,
  navItems,
  primaryNavForPath,
  routeMeta,
  routes,
} from '@/constants/navigation'

const requiredRoutes = [
  routes.workbench,
  routes.import,
  routes.export,
  routes.contacts,
  routes.todos,
  routes.analysis,
  routes.advisor,
  routes.memory,
  routes.models,
  routes.data,
  routes.settings,
]

describe('导航配置', () => {
  it('保留七个主入口，旧页面按其所属主入口高亮', () => {
    expect(navItems.map((item) => item.to)).toEqual([
      routes.workbench,
      routes.contacts,
      routes.import,
      routes.export,
      routes.analysis,
      routes.advisor,
      routes.settings,
    ])
    expect(primaryNavForPath(routes.import)).toBe(routes.import)
    expect(primaryNavForPath(routes.export)).toBe(routes.export)
    expect(primaryNavForPath(routes.memory)).toBe(routes.analysis)
    expect(primaryNavForPath(routes.data)).toBe(routes.settings)
    expect(primaryNavForPath(routes.todos)).toBe(routes.contacts)
    // 帮助与隐私不再占用独立导航入口。
    expect(navItems.map((item) => item.label)).not.toContain('帮助')
    expect(navItems.map((item) => item.label)).not.toContain('隐私与数据')
  })

  it('每个主入口都有页面标题元数据', () => {
    for (const path of requiredRoutes) {
      expect(routeMeta[path]?.title).toBeTruthy()
    }
  })

  it('移动端与桌面使用同样的七个主入口', () => {
    expect(mobilePrimaryNav).toHaveLength(7)
    expect(mobileMoreNav).toHaveLength(0)
    expect(mobilePrimaryNav.length + mobileMoreNav.length).toBe(navItems.length)
  })

  it('联系人详情页有独立标题', () => {
    expect(metaForPath(routes.contactDetail('demo-lin')).title).toBe('联系人详情')
    expect(metaForPath('/unknown-page').title).toBe('页面')
  })
})
