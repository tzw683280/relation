import { beforeEach, describe, expect, it } from 'vitest'

import { relationDb } from '@/lib/db'
import { createBackup, restoreBackup } from '@/lib/db/backup'
import { listContacts } from '@/lib/db/repositories/contacts'
import {
  cleanupLegacyBusinessData,
  clearLegacyBusinessData,
  hasLegacyBusinessData,
  inspectLegacyBusinessData,
  readLegacyMigrationRecord,
  recordLegacyMigrationCompletion,
} from '@/lib/db/legacy-cleanup'
import { seedDemoData } from '@/lib/db/maintenance'
import { freshVault } from '@/test/vault'

describe('旧版业务数据清理', () => {
  beforeEach(async () => {
    await freshVault()
  })

  it('未记录迁移完成时拒绝清理并保留全部数据', async () => {
    await seedDemoData()

    const status = await inspectLegacyBusinessData()
    expect(status.total).toBeGreaterThan(0)
    expect(status.canCleanup).toBe(false)

    await expect(cleanupLegacyBusinessData({ confirm: true })).rejects.toThrow()
    expect(await relationDb().contacts.count()).toBe(2)
    expect(await relationDb().messages.count()).toBe(5)
  })

  it('迁移完成标记为 false 时仍然拒绝清理', async () => {
    await seedDemoData()
    await recordLegacyMigrationCompletion({ completed: false, unsupported: 1, errors: 0 })

    const status = await inspectLegacyBusinessData()
    expect(status.canCleanup).toBe(false)
    await expect(cleanupLegacyBusinessData({ confirm: true })).rejects.toThrow()
    expect(await relationDb().messages.count()).toBe(5)
  })

  it('只清空业务表，保留设备密钥、迁移标记与 RABK 结构', async () => {
    await seedDemoData()
    const deviceKeysBefore = await relationDb().deviceKeys.count()
    expect(deviceKeysBefore).toBeGreaterThan(0)

    await recordLegacyMigrationCompletion({ completed: true, unsupported: 0, errors: 0 })
    const result = await cleanupLegacyBusinessData({ confirm: true })

    expect(result.total).toBeGreaterThan(0)
    expect(await hasLegacyBusinessData()).toBe(false)
    expect(await relationDb().contacts.count()).toBe(0)
    expect(await relationDb().conversations.count()).toBe(0)
    expect(await relationDb().messages.count()).toBe(0)
    expect(await relationDb().contactKeys.count()).toBe(0)
    expect(await relationDb().deviceKeys.count()).toBe(deviceKeysBefore)
    expect(relationDb().tables).toHaveLength(21)

    const marker = await readLegacyMigrationRecord()
    expect(marker?.completed).toBe(true)

    // RABK v1 仍可创建空备份，说明表结构未被删除。
    const backup = await createBackup({ password: 'backup-password-123' })
    expect(backup.preview.totalRecords).toBe(0)
  })

  it('清理前导出的 RABK v1 备份仍可恢复', async () => {
    await seedDemoData()
    const backup = await createBackup({ password: 'backup-password-123' })
    expect(backup.preview.totalRecords).toBeGreaterThan(0)

    await recordLegacyMigrationCompletion({ completed: true, unsupported: 0, errors: 0 })
    await cleanupLegacyBusinessData({ confirm: true })
    expect(await relationDb().contacts.count()).toBe(0)

    const restored = await restoreBackup({
      content: backup.content,
      password: 'backup-password-123',
      mode: 'merge',
    })
    expect(restored.contacts).toBe(2)
    expect(await listContacts()).toHaveLength(2)
  })

  it('删除全部数据后直接清理旧库业务表，不要求迁移标记，保留设备密钥与设置', async () => {
    await seedDemoData()
    const deviceKeysBefore = await relationDb().deviceKeys.count()
    const settingsBefore = await relationDb().settings.count()
    const vaultMetaBefore = await relationDb().vaultMeta.count()

    const result = await clearLegacyBusinessData()

    expect(result.total).toBeGreaterThan(0)
    expect(await relationDb().contacts.count()).toBe(0)
    expect(await relationDb().conversations.count()).toBe(0)
    expect(await relationDb().messages.count()).toBe(0)
    expect(await relationDb().deviceKeys.count()).toBe(deviceKeysBefore)
    expect(await relationDb().settings.count()).toBe(settingsBefore)
    expect(await relationDb().vaultMeta.count()).toBe(vaultMetaBefore)
  })
})
