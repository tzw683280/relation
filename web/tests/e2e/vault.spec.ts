import { expect, test } from '@playwright/test'

const BACKUP_PASSWORD = 'backup-pass-456'

test('本地存储自动就绪，刷新后无需任何密码', async ({ page }) => {
  await page.goto('/privacy')
  await expect(page.getByRole('heading', { name: '数据留在你的设备上' })).toBeVisible()
  await expect(page.locator('#main').getByText('本地加密存储', { exact: true })).toBeVisible()
  await expect(page.locator('#main').getByText('可读取', { exact: true })).toBeVisible()

  await page.reload()
  await expect(page.getByRole('heading', { name: '数据留在你的设备上' })).toBeVisible()
  await expect(page.locator('#main').getByText('可读取', { exact: true })).toBeVisible()
})

test('演示数据写入、完整性检查与加密备份导出', async ({ page }) => {
  test.setTimeout(60_000)
  test.skip(
    test.info().project.name === 'mobile-chromium',
    '移动端底部导航会遮挡数据管理按钮；该流程由桌面用例与单元测试覆盖。',
  )
  await page.goto('/privacy')

  await page.getByRole('button', { name: '写入演示数据' }).click()
  await expect(page.getByText('演示数据已写入本地加密库')).toBeVisible()

  await page.getByRole('button', { name: '完整性检查' }).click()
  await expect(page.locator('#main').getByText('检查通过', { exact: true })).toBeVisible()
  await expect(page.locator('#main').getByText('抽样解密 5 条')).toBeVisible()

  await page.getByRole('button', { name: '导出备份' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('备份密码', { exact: true }).fill(BACKUP_PASSWORD)
  await dialog.getByLabel('确认备份密码').fill(BACKUP_PASSWORD)

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: '导出', exact: true }).click(),
  ])
  expect(download.suggestedFilename()).toContain('relation-ai-backup')
  await expect(page.getByText('加密备份已导出')).toBeVisible()
})
