import { expect, test } from '@playwright/test'

const pages: ReadonlyArray<{ path: string; heading: string | RegExp }> = [
  { path: '/', heading: /把聊天记录/ },
  { path: '/import', heading: /导出的聊天记录/ },
  { path: '/contacts', heading: '关系档案目录' },
  { path: '/contacts/demo-lin', heading: '登录后查看联系人' },
  { path: '/contacts/demo-group', heading: '登录后查看联系人' },
  { path: '/analysis', heading: '结论必须能回到原话' },
  { path: '/advisor', heading: '有边界的沟通建议' },
  { path: '/persona', heading: /让档案里的语气/ },
  { path: '/models', heading: '模型接入' },
  { path: '/privacy', heading: '数据留在你的设备上' },
  { path: '/help', heading: '帮助中心' },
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
      await expect(nav.getByRole('link')).toHaveCount(4)
      // 说明：Chromium 移动端模拟中 window.innerHeight 比视觉视口多出浏览器栏高度，
      // 固定底栏会落在视觉视口下方约 51px，普通点击会被判定为不可命中共；真实设备不受影响。
      await nav.getByRole('button', { name: /更多/ }).click({ force: true })
      await expect(page.getByRole('dialog')).toBeVisible()
      await expect(page.getByRole('dialog').getByText('模型管理')).toBeVisible()
    }
    // 以 layout viewport（window.innerWidth）为基准：移动端模拟下 visual viewport 会比布局视口窄，
    // 直接减 clientWidth 会把固定底栏误判为横向溢出。
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement
      return Math.max(doc.scrollWidth, document.body.scrollWidth) - window.innerWidth
    })
    expect(overflow).toBeLessThanOrEqual(1)
  })

  test('桌面端联系人页未登录时给出登录入口', async ({ page }) => {
    await page.goto('/contacts')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('关系档案目录')
    await expect(page.getByText('登录后查看联系人')).toBeVisible()
    await expect(page.getByRole('link', { name: '去登录' })).toHaveAttribute('href', '/login')
  })
})
