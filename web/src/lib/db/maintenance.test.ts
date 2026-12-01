import { beforeEach, describe, expect, it } from 'vitest'

import { relationDb } from '@/lib/db'
import {
  clearAllLocalData,
  deleteContactCascade,
  getDataCounts,
  runIntegrityCheck,
  seedDemoData,
} from '@/lib/db/maintenance'
import { listContacts } from '@/lib/db/repositories/contacts'
import { getVaultSummary } from '@/lib/vault/vault'
import { freshVault } from '@/test/vault'

describe('本地数据维护', () => {
  beforeEach(async () => {
    await freshVault()
  })

  it('演示数据写入加密库并使用「演示」前缀', async () => {
    const result = await seedDemoData()
    expect(result).toEqual({ contacts: 2, conversations: 2, messages: 5 })

    const counts = await getDataCounts()
    expect(counts).toEqual({ contacts: 2, conversations: 2, messages: 5, contactKeys: 2 })

    const contacts = await listContacts()
    expect(contacts.every((contact) => contact.displayName.startsWith('演示 · '))).toBe(true)
    expect(contacts.every((contact) => contact.readable)).toBe(true)
  })

  it('完整性检查在数据正常时通过', async () => {
    await seedDemoData()
    const report = await runIntegrityCheck()

    expect(report.status).toBe('ok')
    expect(report.issues).toEqual([])
    expect(report.sampledMessages).toBe(5)
    expect(report.counts.messages).toBe(5)
  })

  it('检出被篡改的密文但不自动修复', async () => {
    await seedDemoData()
    const messages = await relationDb().messages.toArray()
    const target = messages[0]
    if (!target) throw new Error('缺少消息')

    const ct = new Uint8Array(target.enc.ct.slice(0))
    ct[0] = (ct[0] ?? 0) ^ 0xff
    await relationDb().messages.put({ ...target, enc: { ...target.enc, ct: ct.buffer } })

    const report = await runIntegrityCheck()
    expect(report.status).toBe('failed')
    expect(report.issues.some((issue) => issue.code === 'sample_decrypt_failed')).toBe(true)
    // 只报告，不修改数据。
    expect(await relationDb().messages.count()).toBe(5)
  })

  it('级联删除会记录任务并保留其他联系人', async () => {
    await seedDemoData()
    const contacts = await listContacts()
    const lin = contacts.find((contact) => contact.displayName.includes('林知远'))
    if (!lin) throw new Error('缺少演示联系人')

    await deleteContactCascade(lin.id)

    const counts = await getDataCounts()
    expect(counts).toEqual({ contacts: 1, conversations: 1, messages: 2, contactKeys: 1 })

    const jobs = await relationDb().jobs.toArray()
    const job = jobs.find((row) => row.type === 'contact_delete')
    expect(job?.status).toBe('done')
    expect(job?.checkpoint).toBe('complete')
  })

  it('清空全部本地数据后回到未初始化状态', async () => {
    await seedDemoData()
    expect(await relationDb().contacts.count()).toBe(2)

    await clearAllLocalData()

    expect(await getVaultSummary()).toBeNull()
    expect(await relationDb().contacts.count()).toBe(0)
    expect(await relationDb().deviceKeys.count()).toBe(0)
    expect(await getDataCounts()).toEqual({
      contacts: 0,
      conversations: 0,
      messages: 0,
      contactKeys: 0,
    })
  })
})
