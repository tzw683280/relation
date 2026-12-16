import { expect, test } from '@playwright/test'

const pages: ReadonlyArray<{ path: string; heading: string | RegExp }> = [
  { path: '/', heading: '工作台' },
  { path: '/import', heading: /导入微信聊天记录/ },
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
  test('移动端底部导航存在且不产生横向滚动', async ({ page }) => {
    await page.goto('/')
    const nav = page.getByRole('navigation', { name: '移动端主导航' })
    if (await nav.isVisible()) {
      await expect(nav.getByRole('link')).toHaveCount(5)
      await expect(nav.getByRole('link', { name: '设置' })).toHaveAttribute('href', '/settings')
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
    await expect(page.getByRole('button', { name: '微信', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'QQ', exact: true })).toBeVisible()
  })
})
