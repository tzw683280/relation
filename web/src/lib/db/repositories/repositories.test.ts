import { beforeEach, describe, expect, it } from 'vitest'

import { isAppError } from '@/lib/errors'
import { relationDb } from '@/lib/db'
import {
  createContact,
  getContact,
  listContacts,
} from '@/lib/db/repositories/contacts'
import {
  createConversation,
  getConversationRow,
  listConversations,
} from '@/lib/db/repositories/conversations'
import {
  countMessages,
  createMessage,
  getMessage,
  getMessageRow,
  listMessages,
} from '@/lib/db/repositories/messages'
import { deleteContactCascade } from '@/lib/db/maintenance'
import { loadContactKey } from '@/lib/vault/keys'
import { freshVault } from '@/test/vault'

const hasCode = (code: string) => (error: unknown) =>
  isAppError(error) && error.code === code

describe('联系人 / 会话 / 消息仓储', () => {
  beforeEach(async () => {
    await freshVault()
  })

  it('联系人明文不落库，读取时按子密钥解密', async () => {
    const contact = await createContact({
      displayName: '林知远',
      platform: 'wechat',
      note: '只存在本地',
    })

    const raw = await relationDb().contacts.get(contact.id)
    expect(raw).toBeDefined()
    expect(JSON.stringify(raw)).not.toContain('林知远')
    expect(JSON.stringify(raw)).not.toContain('只存在本地')
    expect(await relationDb().contactKeys.get(contact.id)).toBeDefined()

    const views = await listContacts()
    expect(views).toHaveLength(1)
    expect(views[0]?.displayName).toBe('林知远')
    expect(views[0]?.readable).toBe(true)
    expect((await getContact(contact.id)).note).toBe('只存在本地')
  })

  it('非法联系人信息被校验拒绝', async () => {
    await expect(createContact({ displayName: '' })).rejects.toSatisfy(
      hasCode('E_VALIDATION_FAILED'),
    )
  })

  it('创建会话会更新联系人统计，且会话不能跨联系人读取', async () => {
    const owner = await createContact({ displayName: '周叙' })
    const stranger = await createContact({ displayName: '陌生人' })
    const conversation = await createConversation({
      contactId: owner.id,
      title: '与周叙的会话',
    })

    const conversations = await listConversations(owner.id)
    expect(conversations).toHaveLength(1)
    expect(conversations[0]?.title).toBe('与周叙的会话')
    expect((await getContact(owner.id)).stats.conversations).toBe(1)

    await expect(getConversationRow(stranger.id, conversation.id)).rejects.toSatisfy(
      hasCode('E_NOT_FOUND'),
    )
    expect(await listConversations(stranger.id)).toEqual([])
  })

  it('消息按时间排序、分页并累计统计', async () => {
    const contact = await createContact({ displayName: '林知远' })
    const conversation = await createConversation({
      contactId: contact.id,
      title: '演示会话',
    })

    for (const [index, text] of ['第一条', '第二条', '第三条'].entries()) {
      await createMessage({
        contactId: contact.id,
        conversationId: conversation.id,
        text,
        isSelf: index % 2 === 0,
        timestamp: 1_000 + index * 1_000,
      })
    }

    const recent = await listMessages({
      contactId: contact.id,
      conversationId: conversation.id,
      limit: 2,
    })
    expect(recent.map((message) => message.text)).toEqual(['第二条', '第三条'])

    const older = await listMessages({
      contactId: contact.id,
      conversationId: conversation.id,
      before: 2_500,
    })
    expect(older.map((message) => message.text)).toEqual(['第一条', '第二条'])

    expect(await countMessages(contact.id)).toBe(3)
    expect((await getContact(contact.id)).stats.messages).toBe(3)

    const listed = await listMessages({
      contactId: contact.id,
      conversationId: conversation.id,
    })
    const first = listed[0]
    if (!first) throw new Error('缺少消息')
    const raw = await relationDb().messages.get(first.id)
    expect(JSON.stringify(raw)).not.toContain('第一条')
    expect((await getMessage(contact.id, first.id)).text).toBe(first.text)
  })

  it('跨联系人无法读取消息，也不能把消息写进他人会话', async () => {
    const owner = await createContact({ displayName: '林知远' })
    const stranger = await createContact({ displayName: '陌生人' })
    const conversation = await createConversation({
      contactId: owner.id,
      title: '演示会话',
    })
    const message = await createMessage({
      contactId: owner.id,
      conversationId: conversation.id,
      text: '私有消息',
      isSelf: false,
    })

    await expect(getMessageRow(stranger.id, message.id)).rejects.toSatisfy(
      hasCode('E_NOT_FOUND'),
    )
    await expect(
      createMessage({
        contactId: stranger.id,
        conversationId: conversation.id,
        text: '越权写入',
        isSelf: true,
      }),
    ).rejects.toSatisfy(hasCode('E_NOT_FOUND'))
  })

  it('密文被篡改时列表降级但不伪造内容', async () => {
    const contact = await createContact({ displayName: '林知远' })
    const raw = await relationDb().contacts.get(contact.id)
    if (!raw) throw new Error('缺少联系人')

    const ct = new Uint8Array(raw.enc.ct.slice(0))
    ct[0] = (ct[0] ?? 0) ^ 0xff
    await relationDb().contacts.put({ ...raw, enc: { ...raw.enc, ct: ct.buffer } })

    const views = await listContacts()
    expect(views[0]?.readable).toBe(false)
    expect(views[0]?.displayName).toBe('（无法解密的联系人）')
  })

  it('级联删除会销毁子密钥并清理关联数据', async () => {
    const target = await createContact({ displayName: '待删除' })
    const kept = await createContact({ displayName: '保留' })
    const conversation = await createConversation({
      contactId: target.id,
      title: '待删除会话',
    })
    await createMessage({
      contactId: target.id,
      conversationId: conversation.id,
      text: '这条会被删除',
      isSelf: false,
    })
    const keptConversation = await createConversation({
      contactId: kept.id,
      title: '保留会话',
    })
    await createMessage({
      contactId: kept.id,
      conversationId: keptConversation.id,
      text: '这条会保留',
      isSelf: true,
    })

    const result = await deleteContactCascade(target.id)
    expect(result.deleted).toBeGreaterThan(0)

    expect(await relationDb().contacts.get(target.id)).toBeUndefined()
    expect(await relationDb().contactKeys.get(target.id)).toBeUndefined()
    expect(await relationDb().conversations.where('contactId').equals(target.id).count()).toBe(0)
    expect(await relationDb().messages.where('contactId').equals(target.id).count()).toBe(0)
    await expect(loadContactKey(target.id)).rejects.toSatisfy(
      hasCode('E_CRYPTO_FAILED'),
    )

    expect(await relationDb().contacts.get(kept.id)).toBeDefined()
    expect(await countMessages(kept.id)).toBe(1)
  })
})
