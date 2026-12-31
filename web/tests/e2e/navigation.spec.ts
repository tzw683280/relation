import { expect, test } from '@playwright/test'
import { mobilePrimaryNav } from '../../src/constants/navigation'

const pages: ReadonlyArray<{ path: string; heading: string | RegExp }> = [
  { path: '/', heading: '工作台' },
  { path: '/import', heading: /导入微信聊天记录/ },
  { path: '/export', heading: '导出' },
  { path: '/contacts', heading: '联系人' },
  { path: '/analysis', heading: '关系档案' },
  { path: '/advisor', heading: '沟通顾问' },
  { path: '/models', heading: '模型接入' },
  { path: '/settings', heading: '设置' },
  { path: '/data', heading: '数据与备份' },
]

test.describe('页面可达性', () => {
  for (const entry of pages) {
    test(`${entry.path} 可打开`, async ({ page }) => {
      await page.goto(entry.path)
      await expect(page.getByRole('heading', { level: 1 })).toContainText(entry.heading)
      await expect(page.locator('body')).not.toContainText('404')
    })
  }

  test('未知路径显示 404', async ({ page }) => {
    await page.goto('/definitely-not-here')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('这个页面不存在')
  })
})

test.describe('响应式与导航', () => {
  test('主导航与屏幕尺寸匹配且不产生横向滚动', async ({ page, isMobile }) => {
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1, name: '工作台' })).toBeVisible()
    const nav = page.getByRole('navigation', { name: '移动端主导航' })
    if (isMobile) {
      await expect(nav).toBeVisible()
      await expect(nav.getByRole('link')).toHaveCount(mobilePrimaryNav.length)
      for (const { label, to } of mobilePrimaryNav) {
        await expect(nav.getByRole('link', { name: label, exact: true })).toHaveAttribute(
          'href',
          to,
        )
      }
    } else {
      await expect(nav).toBeHidden()
    }
    // 以 layout viewport（window.innerWidth）为基准：移动端模拟下 visual viewport 会比布局视口窄，
    // 直接减 clientWidth 会把固定底栏误判为横向溢出。
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement
      return Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth
    })
    expect(overflow).toBeLessThanOrEqual(1)
  })

  test('联系人页提供独立的两个平台入口', async ({ page }) => {
    await page.goto('/contacts')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('联系人')
    const platforms = page.getByRole('group', { name: '切换平台' })
    for (const name of ['QQ', '微信']) {
      const tab = platforms.getByRole('button', { name, exact: true })
      await tab.click()
      await expect(tab).toHaveAttribute('aria-pressed', 'true')
      await expect(page.getByRole('link', { name: `导入${name}记录` })).toHaveAttribute(
        'href',
        '/import',
      )
    }
  })
})
