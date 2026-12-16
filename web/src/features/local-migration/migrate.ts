import { apiRequest } from '@/lib/api-client'
import { requireToken } from '@/features/auth/store'
import { openDatabase } from '@/lib/db'
import { recordLegacyMigrationCompletion } from '@/lib/db/legacy-cleanup'
import { listContacts } from '@/lib/db/repositories/contacts'
import {
  conversationAad,
  decryptWithSchema,
  messageAad,
} from '@/lib/db/repositories/encryption'
import {
  conversationPayloadSchema,
  messagePayloadSchema,
} from '@/lib/db/repositories/payloads'
import { loadContactKey } from '@/lib/vault/keys'
import { decryptJson, recordAad } from '@/lib/vault/crypto'
import { ensureVault } from '@/lib/vault/vault'

/**
 * 旧设备本地加密数据 → 云端的一次性迁移（只读本机，不删除本机数据）。
 *
 * - 只有用户主动触发才执行；
 * - 解密失败的记录保留在本机并计入 unsupported，绝不伪造；
 * - 云端通过 legacy-local 外部键去重，中断后重复执行会自动跳过已迁移记录；
 * - 云端确认成功后才计入 imported。
 */

export interface LocalMigrationSnapshot {
  vaultReady: boolean
  contacts: number
  readableContacts: number
  conversations: number
  messages: number
  reports: number
  warning: string
}

export interface LocalMigrationProgress {
  stage: 'contacts' | 'conversations' | 'messages' | 'reports' | 'done'
  current: number
  total: number
  label: string
}

export interface LocalMigrationResult {
  contacts: { imported: number; existing: number; unsupported: number }
  conversations: { imported: number; existing: number; unsupported: number }
  messages: { imported: number; duplicates: number; unsupported: number }
  reports: { imported: number; existing: number; unsupported: number }
  errors: string[]
  localDataRetained: true
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export async function detectLocalMigrationData(): Promise<LocalMigrationSnapshot> {
  let vaultReady = true
  try {
    await ensureVault()
  } catch {
    vaultReady = false
  }

  const db = await openDatabase()
  const [contacts, conversations, messages, reports] = await Promise.all([
    db.contacts.count(),
    db.conversations.count(),
    db.messages.count(),
    db.reports.count(),
  ])
  let readableContacts = 0
  if (vaultReady) {
    try {
      const list = await listContacts()
      readableContacts = list.filter((contact) => contact.readable).length
    } catch {
      // 读取失败按不可读处理，不阻塞检测。
    }
  }

  return {
    vaultReady,
    contacts,
    readableContacts,
    conversations,
    messages,
    reports,
    warning: vaultReady
      ? '只读取本机旧版本地加密数据；迁移不会删除本机原记录。'
      : '本机设备密钥未就绪，部分旧数据无法解密，将继续保留在本机。',
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const result: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size))
  }
  return result
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '未知错误'
}

export async function runLocalMigration(
  onProgress?: (progress: LocalMigrationProgress) => void,
): Promise<LocalMigrationResult> {
  const token = requireToken()
  const db = await openDatabase()
  const result: LocalMigrationResult = {
    contacts: { imported: 0, existing: 0, unsupported: 0 },
    conversations: { imported: 0, existing: 0, unsupported: 0 },
    messages: { imported: 0, duplicates: 0, unsupported: 0 },
    reports: { imported: 0, existing: 0, unsupported: 0 },
    errors: [],
    localDataRetained: true,
  }

  // 1) 联系人
  const contactViews = await listContacts()
  const localToCloudContact = new Map<string, string>()
  const readableContacts = contactViews.filter((contact) => contact.readable)
  result.contacts.unsupported = contactViews.length - readableContacts.length
  onProgress?.({
    stage: 'contacts',
    current: 0,
    total: readableContacts.length,
    label: '迁移联系人',
  })

  let contactDone = 0
  for (const part of chunk(readableContacts, 200)) {
    try {
      const response = await apiRequest<{
        items: Array<{ localId: string; cloudId: string; status: 'imported' | 'existing' }>
      }>('/api/v1/local-migration/contacts', {
        method: 'POST',
        token,
        body: {
          items: part.map((contact) => ({
            localId: contact.id,
            displayName: contact.displayName,
            platform: contact.platform,
            note: contact.note || null,
          })),
        },
      })
      for (const item of response.items) {
        localToCloudContact.set(item.localId, item.cloudId)
        if (item.status === 'imported') result.contacts.imported += 1
        else result.contacts.existing += 1
      }
    } catch (error) {
      result.contacts.unsupported += part.length
      result.errors.push(`联系人迁移失败：${errorText(error)}`)
    }
    contactDone += part.length
    onProgress?.({
      stage: 'contacts',
      current: contactDone,
      total: readableContacts.length,
      label: '迁移联系人',
    })
  }

  // 2) 会话（按联系人读取，确保解密密钥正确）
  const localToCloudConversation = new Map<string, string>()
  const localConversationMeta = new Map<string, { isGroup: boolean; contactId: string; title: string }>()
  const pendingConversations: Array<{
    localId: string
    contactId: string
    title: string
    isGroup: boolean
  }> = []

  for (const row of await db.conversations.toArray()) {
    const cloudContactId = localToCloudContact.get(row.contactId)
    if (!cloudContactId) {
      result.conversations.unsupported += 1
      continue
    }
    try {
      const key = await loadContactKey(row.contactId)
      const payload = await decryptWithSchema(
        conversationPayloadSchema,
        key,
        row.enc,
        conversationAad(row.contactId, row.id, row.enc.kv),
      )
      pendingConversations.push({
        localId: row.id,
        contactId: cloudContactId,
        title: payload.title,
        isGroup: row.isGroup,
      })
      localConversationMeta.set(row.id, {
        isGroup: row.isGroup,
        contactId: row.contactId,
        title: payload.title,
      })
    } catch {
      result.conversations.unsupported += 1
    }
  }

  const allLocalConversations = await db.conversations.toArray()
  onProgress?.({
    stage: 'conversations',
    current: 0,
    total: pendingConversations.length,
    label: '迁移会话',
  })
  let conversationDone = 0
  for (const part of chunk(pendingConversations, 200)) {
    try {
      const response = await apiRequest<{
        items: Array<{ localId: string; cloudId: string; status: 'imported' | 'existing' }>
      }>('/api/v1/local-migration/conversations', {
        method: 'POST',
        token,
        body: { items: part },
      })
      for (const item of response.items) {
        localToCloudConversation.set(item.localId, item.cloudId)
        if (item.status === 'imported') result.conversations.imported += 1
        else result.conversations.existing += 1
      }
    } catch (error) {
      result.conversations.unsupported += part.length
      result.errors.push(`会话迁移失败：${errorText(error)}`)
    }
    conversationDone += part.length
    onProgress?.({
      stage: 'conversations',
      current: conversationDone,
      total: pendingConversations.length,
      label: '迁移会话',
    })
  }

  // 3) 消息：逐会话解密后分批上传
  const contactNameById = new Map(
    readableContacts.map((contact) => [contact.id, contact.displayName]),
  )
  const totalMessages = await db.messages.count()
  onProgress?.({ stage: 'messages', current: 0, total: totalMessages, label: '迁移聊天消息' })
  let messageDone = 0

  for (const [localConversationId, cloudConversationId] of localToCloudConversation) {
    const meta = localConversationMeta.get(localConversationId)
    if (!meta) continue
    const cloudContactId = localToCloudContact.get(meta.contactId)
    if (!cloudContactId) {
      result.messages.unsupported += await db.messages
        .where('conversationId')
        .equals(localConversationId)
        .count()
      continue
    }

    const rows = await db.messages.where('conversationId').equals(localConversationId).toArray()
    const items: Array<Record<string, unknown>> = []
    for (const row of rows) {
      messageDone += 1
      if (row.timestamp === null) {
        result.messages.unsupported += 1
        continue
      }
      // 消息的联系人必须与会话一致，避免把不同联系人的内容混入同一会话。
      if (row.contactId !== meta.contactId) {
        result.messages.unsupported += 1
        continue
      }
      try {
        const key = await loadContactKey(row.contactId)
        const payload = await decryptWithSchema(
          messagePayloadSchema,
          key,
          row.enc,
          messageAad(row.contactId, row.id, row.enc.kv),
        )
        const otherName = meta.isGroup ? '群成员' : (contactNameById.get(meta.contactId) ?? '对方')
        items.push({
          localId: row.id,
          conversationId: cloudConversationId,
          contactId: cloudContactId,
          isSelf: row.isSelf,
          senderName: row.isSelf ? '我' : otherName,
          kind: row.type,
          text: payload.text ?? '',
          sentAt: new Date(row.timestamp).toISOString(),
          quote: payload.quote ?? null,
          mediaLabel: payload.mediaLabel ?? null,
          senderKeyHash: row.senderKeyHash ?? null,
        })
      } catch {
        result.messages.unsupported += 1
      }
    }

    for (const part of chunk(items, 300)) {
      try {
        const response = await apiRequest<{
          received: number
          imported: number
          duplicates: number
        }>('/api/v1/local-migration/messages', {
          method: 'POST',
          token,
          body: { items: part },
        })
        result.messages.imported += response.imported
        result.messages.duplicates += response.duplicates
      } catch (error) {
        result.messages.unsupported += part.length
        result.errors.push(`消息迁移失败：${errorText(error)}`)
      }
    }
    onProgress?.({
      stage: 'messages',
      current: messageDone,
      total: totalMessages,
      label: '迁移聊天消息',
    })
  }

  // 未能映射到云端的会话，其消息无法可靠归属，明确计入未迁移。
  for (const conversation of allLocalConversations) {
    if (localToCloudConversation.has(conversation.id)) continue
    result.messages.unsupported += await db.messages
      .where('conversationId')
      .equals(conversation.id)
      .count()
  }

  // 4) 旧本地报告：可识别结构才上传，无法识别保留本机
  const reportRows = await db.reports.toArray()
  onProgress?.({ stage: 'reports', current: 0, total: reportRows.length, label: '迁移历史报告' })
  const reportItems: Array<Record<string, unknown>> = []
  for (const row of reportRows) {
    const contactId = asString(row.contactId)
    if (!contactId || !row.enc) {
      result.reports.unsupported += 1
      continue
    }
    try {
      const key = await loadContactKey(contactId)
      const envelope = row.enc
      const plain = asRecord(
        await decryptJson<unknown>(
          key,
          envelope,
          recordAad('reports', row.id, contactId, envelope.ev, envelope.kv),
        ),
      )
      if (!plain) {
        result.reports.unsupported += 1
        continue
      }
      const content =
        asRecord(plain.content) ??
        (Array.isArray(plain.sections) || typeof plain.headline === 'string' ? plain : null)
      if (!content) {
        result.reports.unsupported += 1
        continue
      }
      const cloudContactId = localToCloudContact.get(contactId) ?? null
      const localConversationId = asString(row.conversationId)
      const cloudConversationId = localConversationId
        ? (localToCloudConversation.get(localConversationId) ?? null)
        : null
      const createdAt = asNumber(row.createdAt)
      reportItems.push({
        localId: row.id,
        contactId: cloudContactId,
        conversationId: cloudConversationId,
        title:
          asString(plain.title) ||
          asString(plain.headline) ||
          asString(plain.reportTitle) ||
          '旧本地关系报告',
        content,
        provider: asString(plain.provider) || null,
        model: asString(plain.model) || null,
        createdAt: createdAt ? new Date(createdAt).toISOString() : null,
      })
    } catch {
      result.reports.unsupported += 1
    }
  }

  for (const part of chunk(reportItems, 50)) {
    try {
      const response = await apiRequest<{
        items: Array<{ status: 'imported' | 'existing' }>
      }>('/api/v1/local-migration/reports', {
        method: 'POST',
        token,
        body: { items: part },
      })
      for (const item of response.items) {
        if (item.status === 'imported') result.reports.imported += 1
        else result.reports.existing += 1
      }
    } catch (error) {
      result.reports.unsupported += part.length
      result.errors.push(`报告迁移失败：${errorText(error)}`)
    }
  }
  onProgress?.({
    stage: 'done',
    current: reportRows.length,
    total: reportRows.length,
    label: '迁移完成',
  })

  const unsupported =
    result.contacts.unsupported +
    result.conversations.unsupported +
    result.messages.unsupported +
    result.reports.unsupported
  try {
    await recordLegacyMigrationCompletion({
      completed: unsupported === 0 && result.errors.length === 0,
      unsupported,
      errors: result.errors.length,
    })
  } catch {
    result.errors.push('迁移完成标记写入失败；旧版业务数据清理将保持关闭')
  }

  return result
}
