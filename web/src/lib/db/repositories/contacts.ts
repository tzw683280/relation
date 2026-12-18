import { AppError, errorCodes } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'
import { openDatabase } from '@/lib/db'
import type { ContactRow, ContactStats, Platform } from '@/lib/db/schema'
import { contactPayloadSchema, type ContactPayload } from '@/lib/db/repositories/payloads'
import { contactAad, decryptWithSchema, encryptPayload } from '@/lib/db/repositories/encryption'
import { randomId } from '@/lib/vault/crypto'
import {
  createContactKey,
  deleteContactKey,
  loadContactKey,
  requireSession,
} from '@/lib/vault/keys'

export interface NewContactInput {
  displayName: string
  platform?: Platform
  aliases?: string[]
  note?: string
  relationshipLabel?: string
}

export interface ContactView extends ContactPayload {
  id: string
  platform: Platform
  status: ContactRow['status']
  createdAt: number
  updatedAt: number
  stats: ContactStats
  /** 子密钥缺失或密文损坏时为 false；列表仍可展示，但不会伪造明文。 */
  readable: boolean
}

const emptyStats: ContactStats = {
  conversations: 0,
  messages: 0,
  firstAt: null,
  lastAt: null,
}

function unavailableView(row: ContactRow): ContactView {
  return {
    id: row.id,
    platform: row.platform,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    stats: row.stats,
    readable: false,
    displayName: '（无法解密的联系人）',
    aliases: [],
    note: '',
    relationshipLabel: '',
  }
}

async function decryptRow(row: ContactRow): Promise<ContactView> {
  const key = await loadContactKey(row.id)
  const payload = await decryptWithSchema(
    contactPayloadSchema,
    key,
    row.enc,
    contactAad(row.id, row.enc.kv),
  )
  return {
    ...payload,
    id: row.id,
    platform: row.platform,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    stats: row.stats,
    readable: true,
  }
}

export async function contactExists(contactId: string): Promise<boolean> {
  const db = await openDatabase()
  return (await db.contacts.get(contactId)) !== undefined
}

export async function createContact(input: NewContactInput): Promise<ContactView> {
  const parsed = contactPayloadSchema.safeParse({
    displayName: input.displayName,
    aliases: input.aliases ?? [],
    note: input.note ?? '',
    relationshipLabel: input.relationshipLabel ?? '',
  })
  if (!parsed.success) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: parsed.error.issues[0]?.message ?? '联系人信息格式不正确',
    })
  }

  const session = requireSession()
  const id = randomId()
  const now = Date.now()
  const key = await createContactKey(id)
  const row: ContactRow = {
    id,
    platform: input.platform ?? 'other',
    status: 'active',
    createdAt: now,
    updatedAt: now,
    stats: { ...emptyStats },
    enc: await encryptPayload(
      key,
      parsed.data,
      contactAad(id, session.keyVersion),
      session.keyVersion,
    ),
  }

  const db = await openDatabase()
  try {
    await db.contacts.add(row)
  } catch (error) {
    // 联系人写入失败时回收子密钥，避免留下无主密钥。
    await deleteContactKey(id).catch(() => undefined)
    throw new AppError({
      code: errorCodes.storageUnavailable,
      message: '联系人写入失败',
      cause: error,
    })
  }

  logger.info('contact_created', { contactId: id })
  return decryptRow(row)
}

/** 全量解密联系人；单条损坏不阻塞列表，也不暴露伪造内容。 */
export async function listContacts(): Promise<ContactView[]> {
  const db = await openDatabase()
  const rows = await db.contacts.orderBy('updatedAt').reverse().toArray()
  const views: ContactView[] = []
  for (const row of rows) {
    try {
      views.push(await decryptRow(row))
    } catch {
      logger.warn('contact_decrypt_failed', { contactId: row.id })
      views.push(unavailableView(row))
    }
  }
  return views
}

export async function getContactRow(contactId: string): Promise<ContactRow> {
  const db = await openDatabase()
  const row = await db.contacts.get(contactId)
  if (!row) {
    throw new AppError({ code: errorCodes.notFound, message: '联系人不存在' })
  }
  return row
}

export async function getContact(contactId: string): Promise<ContactView> {
  return decryptRow(await getContactRow(contactId))
}

export async function updateContact(
  contactId: string,
  patch: Partial<NewContactInput>,
): Promise<ContactView> {
  const session = requireSession()
  const db = await openDatabase()
  const row = await getContactRow(contactId)
  const current = await decryptRow(row)
  const merged = contactPayloadSchema.safeParse({
    displayName: patch.displayName ?? current.displayName,
    aliases: patch.aliases ?? current.aliases,
    note: patch.note ?? current.note,
    relationshipLabel: patch.relationshipLabel ?? current.relationshipLabel,
  })
  if (!merged.success) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: merged.error.issues[0]?.message ?? '联系人信息格式不正确',
    })
  }

  const next: ContactRow = {
    ...row,
    platform: patch.platform ?? row.platform,
    updatedAt: Date.now(),
    enc: await encryptPayload(
      await loadContactKey(contactId),
      merged.data,
      contactAad(contactId, session.keyVersion),
      session.keyVersion,
    ),
  }
  await db.contacts.put(next)
  return decryptRow(next)
}

export async function updateContactStats(
  contactId: string,
  mutate: (stats: ContactStats) => ContactStats,
): Promise<void> {
  const db = await openDatabase()
  const row = await db.contacts.get(contactId)
  if (!row) {
    throw new AppError({ code: errorCodes.notFound, message: '联系人不存在' })
  }
  await db.contacts.put({
    ...row,
    stats: mutate(row.stats),
    updatedAt: Date.now(),
  })
  logger.info('contact_stats_updated', { contactId })
}
