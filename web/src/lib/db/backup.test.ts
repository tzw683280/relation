import { beforeEach, describe, expect, it } from 'vitest'

import { isAppError } from '@/lib/errors'
import { relationDb } from '@/lib/db'
import { createBackup, inspectBackup, restoreBackup } from '@/lib/db/backup'
import { deleteContactCascade, seedDemoData } from '@/lib/db/maintenance'
import { listContacts } from '@/lib/db/repositories/contacts'
import { listConversations } from '@/lib/db/repositories/conversations'
import { listMessages } from '@/lib/db/repositories/messages'
import { freshVault } from '@/test/vault'

const BACKUP_PASSWORD = 'backup-password-123'

const hasCode = (code: string) => (error: unknown) =>
  isAppError(error) && error.code === code

async function seedAndBackup() {
  await seedDemoData()
  const backup = await createBackup({ password: BACKUP_PASSWORD })
  return backup
}

function tamper<T extends { chunks: Array<{ ct: string }> }>(file: T): string {
  const target = file.chunks[0]
  if (!target) throw new Error('备份没有数据块')
  target.ct = `${target.ct.slice(0, -8)}AAAAAAAA`
  return JSON.stringify(file)
}

describe('RABK v1 加密备份', () => {
  beforeEach(async () => {
    await freshVault()
  })

  it('导出内容不含明文，也不包含 API Key 与保险库元数据', async () => {
    await relationDb().providerConfigs.put({
      id: 'openai',
      secret: 'sk-should-never-be-exported',
    })

    const backup = await seedAndBackup()

    expect(backup.preview.totalRecords).toBeGreaterThan(0)
    expect(backup.preview.contacts).toHaveLength(2)
    expect(backup.preview.entityCounts.messages).toBe(5)

    expect(backup.content).not.toContain('那版方案')
    expect(backup.content).not.toContain('演示 · 林知远')
    expect(backup.content).not.toContain('sk-should-never-be-exported')
    expect(backup.content).not.toContain('providerConfigs')
    expect(backup.content).not.toContain('contactKeys')
    expect(backup.preview.entityCounts.providerConfigs).toBeUndefined()
  })

  it('使用正确密码可以预览备份', async () => {
    const backup = await seedAndBackup()
    const preview = await inspectBackup(backup.content, BACKUP_PASSWORD)

    expect(preview.contacts.map((contact) => contact.displayName).sort()).toEqual([
      '演示 · 周叙',
      '演示 · 林知远',
    ])
    expect(preview.schemaVersion).toBe(1)
  })

  it('错误密码无法读取备份内容', async () => {
    const backup = await seedAndBackup()
    await expect(
      inspectBackup(backup.content, 'wrong-backup-password'),
    ).rejects.toSatisfy(hasCode('E_BACKUP_DECRYPT_FAILED'))
  })

  it('数据块被篡改时校验失败', async () => {
    const backup = await seedAndBackup()
    const file = JSON.parse(backup.content)
    await expect(
      inspectBackup(tamper(file), BACKUP_PASSWORD),
    ).rejects.toSatisfy(hasCode('E_BACKUP_INVALID'))
  })

  it('数据块被截断时校验失败', async () => {
    const backup = await seedAndBackup()
    const file = JSON.parse(backup.content) as { chunks: Array<{ ct: string }> }
    file.chunks.pop()
    await expect(
      inspectBackup(JSON.stringify(file), BACKUP_PASSWORD),
    ).rejects.toSatisfy(hasCode('E_BACKUP_INVALID'))
  })

  it('非法 JSON 与未知格式都会被拒绝', async () => {
    await expect(inspectBackup('{not-json', BACKUP_PASSWORD)).rejects.toSatisfy(
      hasCode('E_BACKUP_INVALID'),
    )
    await expect(
      inspectBackup(JSON.stringify({ hello: 'world' }), BACKUP_PASSWORD),
    ).rejects.toSatisfy(hasCode('E_BACKUP_INVALID'))
  })

  it('恢复后联系人、会话与消息可正常解密，统计被重算', async () => {
    const backup = await seedAndBackup()
    const contacts = await listContacts()
    const lin = contacts.find((contact) => contact.displayName.includes('林知远'))
    if (!lin) throw new Error('缺少演示联系人')
    await deleteContactCascade(lin.id)
    expect(await listContacts()).toHaveLength(1)

    const result = await restoreBackup({
      content: backup.content,
      password: BACKUP_PASSWORD,
      mode: 'merge',
    })
    expect(result.contacts).toBe(2)

    const restored = await listContacts()
    expect(restored).toHaveLength(2)
    const restoredLin = restored.find((contact) => contact.displayName.includes('林知远'))
    if (!restoredLin) throw new Error('恢复后缺少联系人')
    expect(restoredLin.readable).toBe(true)
    expect(restoredLin.stats.messages).toBe(3)

    const conversations = await listConversations(restoredLin.id)
    const conversation = conversations[0]
    if (!conversation) throw new Error('恢复后缺少会话')
    const messages = await listMessages({
      contactId: restoredLin.id,
      conversationId: conversation.id,
    })
    expect(messages).toHaveLength(3)
    expect(messages.map((message) => message.text).join('')).toContain('那版方案')
  })

  it('重复合并恢复不会产生重复记录', async () => {
    const backup = await seedAndBackup()
    await restoreBackup({ content: backup.content, password: BACKUP_PASSWORD, mode: 'merge' })
    await restoreBackup({ content: backup.content, password: BACKUP_PASSWORD, mode: 'merge' })

    expect(await relationDb().contacts.count()).toBe(2)
    expect(await relationDb().messages.count()).toBe(5)
  })

  it('替换模式会先清理备份内联系人的现有数据', async () => {
    const backup = await seedAndBackup()
    const contacts = await listContacts()
    const zhou = contacts.find((contact) => contact.displayName.includes('周叙'))
    if (!zhou) throw new Error('缺少演示联系人')
    await deleteContactCascade(zhou.id)

    const result = await restoreBackup({
      content: backup.content,
      password: BACKUP_PASSWORD,
      mode: 'replace',
    })
    expect(result.mode).toBe('replace')
    expect(await relationDb().contacts.count()).toBe(2)
    expect(await relationDb().messages.count()).toBe(5)
    expect(await listContacts()).toHaveLength(2)
  })

  it('损坏备份不会写入正式库', async () => {
    const backup = await seedAndBackup()
    const contacts = await listContacts()
    const lin = contacts.find((contact) => contact.displayName.includes('林知远'))
    if (!lin) throw new Error('缺少演示联系人')
    await deleteContactCascade(lin.id)
    const before = await relationDb().contacts.count()

    const file = JSON.parse(backup.content)
    await expect(
      restoreBackup({
        content: tamper(file),
        password: BACKUP_PASSWORD,
        mode: 'merge',
      }),
    ).rejects.toSatisfy(hasCode('E_BACKUP_INVALID'))

    expect(await relationDb().contacts.count()).toBe(before)
  })
})
