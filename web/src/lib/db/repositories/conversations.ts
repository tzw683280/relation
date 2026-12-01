import { AppError, errorCodes } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'
import { openDatabase } from '@/lib/db'
import type { ConversationRow, Platform } from '@/lib/db/schema'
import {
  conversationPayloadSchema,
  type ConversationPayload,
} from '@/lib/db/repositories/payloads'
import {
  conversationAad,
  decryptWithSchema,
  encryptPayload,
} from '@/lib/db/repositories/encryption'
import { getContactRow } from '@/lib/db/repositories/contacts'
import { loadContactKey, requireSession } from '@/lib/vault/keys'
import { randomId } from '@/lib/vault/crypto'

export interface NewConversationInput {
  contactId: string
  title: string
  isGroup?: boolean
  participantCount?: number
  participantDisplayNames?: string[]
}

export interface ConversationView extends ConversationPayload {
  id: string
  contactId: string
  platform: Platform
  isGroup: boolean
  participantCount: number
  messageCount: number
  firstMessageAt: number | null
  lastMessageAt: number | null
}

async function decryptRow(row: ConversationRow): Promise<ConversationView> {
  const key = await loadContactKey(row.contactId)
  const payload = await decryptWithSchema(
    conversationPayloadSchema,
    key,
    row.enc,
    conversationAad(row.contactId, row.id, row.enc.kv),
  )
  return {
    ...payload,
    id: row.id,
    contactId: row.contactId,
    platform: row.platform,
    isGroup: row.isGroup,
    participantCount: row.participantCount,
    messageCount: row.messageCount,
    firstMessageAt: row.firstMessageAt,
    lastMessageAt: row.lastMessageAt,
  }
}

export async function createConversation(
  input: NewConversationInput,
): Promise<ConversationView> {
  const session = requireSession()
  const contact = await getContactRow(input.contactId)
  const parsed = conversationPayloadSchema.safeParse({
    title: input.title,
    participantDisplayNames: input.participantDisplayNames ?? [],
  })
  if (!parsed.success) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: parsed.error.issues[0]?.message ?? '会话标题格式不正确',
    })
  }

  const db = await openDatabase()
  const key = await loadContactKey(input.contactId)
  const id = randomId()
  const now = Date.now()
  const row: ConversationRow = {
    id,
    contactId: input.contactId,
    platform: contact.platform,
    isGroup: input.isGroup ?? false,
    participantCount: input.participantCount ?? 0,
    messageCount: 0,
    firstMessageAt: null,
    lastMessageAt: null,
    importIds: [],
    enc: await encryptPayload(
      key,
      parsed.data,
      conversationAad(input.contactId, id, session.keyVersion),
      session.keyVersion,
    ),
  }

  await db.transaction('rw', db.conversations, db.contacts, async () => {
    await db.conversations.add(row)
    // 使用整行 put：避免 Table.update 深拷贝二进制信封时丢失 IV / 密文。
    await db.contacts.put({
      ...contact,
      stats: { ...contact.stats, conversations: contact.stats.conversations + 1 },
      updatedAt: now,
    })
  })

  logger.info('conversation_created', { contactId: input.contactId, conversationId: id })
  return decryptRow(row)
}

export async function listConversations(contactId: string): Promise<ConversationView[]> {
  const db = await openDatabase()
  const rows = await db.conversations.where('contactId').equals(contactId).toArray()
  rows.sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
  const views: ConversationView[] = []
  for (const row of rows) views.push(await decryptRow(row))
  return views
}

export async function getConversationRow(
  contactId: string,
  conversationId: string,
): Promise<ConversationRow> {
  const db = await openDatabase()
  const row = await db.conversations.get(conversationId)
  // 隔离：即使已知 conversationId，跨联系人读取也一律视为不存在。
  if (!row || row.contactId !== contactId) {
    throw new AppError({ code: errorCodes.notFound, message: '会话不属于该联系人' })
  }
  return row
}

export async function getConversation(
  contactId: string,
  conversationId: string,
): Promise<ConversationView> {
  return decryptRow(await getConversationRow(contactId, conversationId))
}

/** 仅允许同一联系人下的会话更新，避免错误写入。 */
export async function updateConversationRow(
  contactId: string,
  conversationId: string,
  patch: Partial<ConversationRow>,
): Promise<void> {
  const row = await getConversationRow(contactId, conversationId)
  const db = await openDatabase()
  await db.conversations.put({ ...row, ...patch, contactId: row.contactId })
}
