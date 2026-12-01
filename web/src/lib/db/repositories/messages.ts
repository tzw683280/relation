import { AppError, errorCodes } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'
import { openDatabase } from '@/lib/db'
import type {
  MessageRow,
  MessageType,
  Platform,
  Provenance,
  TimeConfidence,
} from '@/lib/db/schema'
import {
  messagePayloadSchema,
  type MessagePayload,
} from '@/lib/db/repositories/payloads'
import {
  decryptWithSchema,
  encryptPayload,
  messageAad,
} from '@/lib/db/repositories/encryption'
import { getConversationRow } from '@/lib/db/repositories/conversations'
import { getContactRow } from '@/lib/db/repositories/contacts'
import { getHmacKey, loadContactKey, requireSession } from '@/lib/vault/keys'
import { hmacHex, randomId } from '@/lib/vault/crypto'

export interface NewMessageInput {
  contactId: string
  conversationId: string
  text: string
  isSelf: boolean
  timestamp?: number | null
  timeConfidence?: TimeConfidence
  type?: MessageType
  senderKeyHash?: string
  quote?: string
  mediaLabel?: string
}

export interface MessageView extends MessagePayload {
  id: string
  contactId: string
  conversationId: string
  senderKeyHash: string
  isSelf: boolean
  timestamp: number | null
  timeConfidence: TimeConfidence
  type: MessageType
  contentHash: string
  flags: string[]
  dedup: MessageRow['dedup']
}

function buildProvenance(platform: Platform): Provenance {
  const now = Date.now()
  return {
    platform,
    importId: 'local',
    sourceFileName: 'local',
    parserId: 'local',
    parserVersion: '1.0.0',
    normalizerVersion: '1.0.0',
    importedAt: now,
    userEdited: false,
  }
}

async function decryptRow(row: MessageRow): Promise<MessageView> {
  const key = await loadContactKey(row.contactId)
  const payload = await decryptWithSchema(
    messagePayloadSchema,
    key,
    row.enc,
    messageAad(row.contactId, row.id, row.enc.kv),
  )
  return {
    ...payload,
    id: row.id,
    contactId: row.contactId,
    conversationId: row.conversationId,
    senderKeyHash: row.senderKeyHash,
    isSelf: row.isSelf,
    timestamp: row.timestamp,
    timeConfidence: row.timeConfidence,
    type: row.type,
    contentHash: row.contentHash,
    flags: row.flags,
    dedup: row.dedup,
  }
}

export async function createMessage(input: NewMessageInput): Promise<MessageView> {
  const session = requireSession()
  const contact = await getContactRow(input.contactId)
  await getConversationRow(input.contactId, input.conversationId)

  const parsed = messagePayloadSchema.safeParse({
    text: input.text,
    quote: input.quote,
    mediaLabel: input.mediaLabel,
  })
  if (!parsed.success) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: parsed.error.issues[0]?.message ?? '消息内容格式不正确',
    })
  }

  const hmac = getHmacKey()
  const timestamp = input.timestamp === undefined ? Date.now() : input.timestamp
  const timeConfidence =
    input.timeConfidence ?? (timestamp === null ? 'missing' : 'exact_ms')
  const type = input.type ?? 'text'
  const senderKeyHash =
    input.senderKeyHash ??
    (await hmacHex(hmac, input.isSelf ? 'self' : `contact:${input.contactId}`))
  const contentHash = await hmacHex(
    hmac,
    `${input.conversationId}|${timestamp ?? ''}|${input.isSelf ? 1 : 0}|${type}|${parsed.data.text}`,
  )

  const key = await loadContactKey(input.contactId)
  const id = randomId()
  const row: MessageRow = {
    id,
    contactId: input.contactId,
    conversationId: input.conversationId,
    senderKeyHash,
    isSelf: input.isSelf,
    timestamp,
    timeConfidence,
    type,
    contentHash,
    flags: timestamp === null ? ['time_missing'] : [],
    dedup: { status: 'unique' },
    provenance: buildProvenance(contact.platform),
    enc: await encryptPayload(
      key,
      parsed.data,
      messageAad(input.contactId, id, session.keyVersion),
      session.keyVersion,
    ),
  }

  const db = await openDatabase()
  await db.transaction('rw', db.messages, db.conversations, db.contacts, async () => {
    await db.messages.add(row)
    const conversation = await db.conversations.get(input.conversationId)
    if (conversation) {
      await db.conversations.put({
        ...conversation,
        messageCount: conversation.messageCount + 1,
        firstMessageAt:
          timestamp === null
            ? conversation.firstMessageAt
            : conversation.firstMessageAt === null
              ? timestamp
              : Math.min(conversation.firstMessageAt, timestamp),
        lastMessageAt:
          timestamp === null
            ? conversation.lastMessageAt
            : conversation.lastMessageAt === null
              ? timestamp
              : Math.max(conversation.lastMessageAt, timestamp),
      })
    }
    const contactRow = await db.contacts.get(input.contactId)
    if (contactRow) {
      const stats = contactRow.stats
      await db.contacts.put({
        ...contactRow,
        updatedAt: Date.now(),
        stats: {
          ...stats,
          messages: stats.messages + 1,
          firstAt:
            timestamp === null
              ? stats.firstAt
              : stats.firstAt === null
                ? timestamp
                : Math.min(stats.firstAt, timestamp),
          lastAt:
            timestamp === null
              ? stats.lastAt
              : stats.lastAt === null
                ? timestamp
                : Math.max(stats.lastAt, timestamp),
        },
      })
    }
  })

  logger.info('message_created', { contactId: input.contactId, conversationId: input.conversationId })
  return decryptRow(row)
}

export async function getMessageRow(
  contactId: string,
  messageId: string,
): Promise<MessageRow> {
  const db = await openDatabase()
  const row = await db.messages.get(messageId)
  if (!row || row.contactId !== contactId) {
    throw new AppError({ code: errorCodes.notFound, message: '消息不属于该联系人' })
  }
  return row
}

export async function getMessage(contactId: string, messageId: string): Promise<MessageView> {
  return decryptRow(await getMessageRow(contactId, messageId))
}

export interface ListMessagesOptions {
  contactId: string
  conversationId: string
  /** 只返回时间早于该游标的消息。 */
  before?: number
  limit?: number
}

/** 会话内翻页：先校验会话归属，再按时间升序返回最近一页。 */
export async function listMessages(options: ListMessagesOptions): Promise<MessageView[]> {
  const { contactId, conversationId, before } = options
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 500)
  await getConversationRow(contactId, conversationId)

  const db = await openDatabase()
  const rows = (await db.messages.where('conversationId').equals(conversationId).toArray())
    .filter((row) => row.contactId === contactId)
    .filter((row) => before === undefined || (row.timestamp !== null && row.timestamp < before))
    .sort((a, b) => {
      if (a.timestamp === b.timestamp) return a.id.localeCompare(b.id)
      if (a.timestamp === null) return 1
      if (b.timestamp === null) return -1
      return a.timestamp - b.timestamp
    })

  const page = rows.slice(-limit)
  const views: MessageView[] = []
  for (const row of page) views.push(await decryptRow(row))
  return views
}

export async function countMessages(
  contactId: string,
  conversationId?: string,
): Promise<number> {
  const db = await openDatabase()
  if (conversationId) {
    return db.messages
      .where('conversationId')
      .equals(conversationId)
      .filter((row) => row.contactId === contactId)
      .count()
  }
  return db.messages.where('contactId').equals(contactId).count()
}
