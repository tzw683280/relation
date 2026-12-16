import { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { recordAudit, requestIp } from '../../lib/audit.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { encryptJson, encryptText } from '../../lib/data-crypto.js'

/**
 * 旧设备本地数据 → 云端的一次性迁移。
 *
 * - 只接受解密后的业务内容，由前端在用户点击后上传；不会读取本机原始密文。
 * - 联系人/会话/消息/报告都使用稳定的 `legacy-local:*` 外部键，重复执行自动去重。
 * - 每次成功写入后登记 legacy_import_records，便于统计成功、重复与失败。
 * - 云端确认成功才计入 imported；失败不会删除本机原记录。
 */

const localIdSchema = z.string().min(1).max(160)

const contactItemSchema = z.object({
  localId: localIdSchema,
  displayName: z.string().trim().min(1).max(200),
  platform: z.string().max(40).optional(),
  note: z.string().max(500).nullish(),
})

const conversationItemSchema = z.object({
  localId: localIdSchema,
  contactId: z.string().uuid(),
  title: z.string().trim().min(1).max(200),
  isGroup: z.boolean().default(false),
})

const messageItemSchema = z.object({
  localId: localIdSchema,
  conversationId: z.string().uuid(),
  contactId: z.string().uuid(),
  isSelf: z.boolean(),
  senderName: z.string().max(200).nullish(),
  kind: z.string().max(50).default('text'),
  text: z.string().max(100_000),
  sentAt: z.coerce.date(),
  quote: z.string().max(2000).nullish(),
  mediaLabel: z.string().max(500).nullish(),
  senderKeyHash: z.string().max(200).nullish(),
})

const reportItemSchema = z.object({
  localId: localIdSchema,
  contactId: z.string().uuid().nullish(),
  conversationId: z.string().uuid().nullish(),
  title: z.string().trim().min(1).max(300),
  content: z.record(z.string(), z.unknown()),
  provider: z.string().max(100).nullish(),
  model: z.string().max(200).nullish(),
  createdAt: z.coerce.date().nullish(),
})

const contactsBodySchema = z.object({ items: z.array(contactItemSchema).max(500) })
const conversationsBodySchema = z.object({ items: z.array(conversationItemSchema).max(500) })
const messagesBodySchema = z.object({ items: z.array(messageItemSchema).max(500) })
const reportsBodySchema = z.object({ items: z.array(reportItemSchema).max(200) })

async function assertContactOwned(userId: string, contactId: string): Promise<void> {
  const result = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
    contactId,
    userId,
  ])
  if (result.rows.length === 0) {
    throw new AppError(errorCodes.notFound, '目标联系人不属于当前用户', 404)
  }
}

async function assertConversationOwned(
  userId: string,
  conversationId: string,
  contactId: string,
): Promise<void> {
  const result = await pool.query(
    'SELECT id FROM conversations WHERE id = $1 AND user_id = $2 AND contact_id = $3',
    [conversationId, userId, contactId],
  )
  if (result.rows.length === 0) {
    throw new AppError(errorCodes.notFound, '目标会话不属于当前联系人或当前用户', 404)
  }
}

async function recordMigrated(
  client: PoolClient,
  args: {
    userId: string
    sourceKey: string
    status: 'imported' | 'existing' | 'unsupported' | 'failed'
    contactId: string | null
    entityId: string | null
    reason: string | null
  },
): Promise<void> {
  await client.query(
    `INSERT INTO legacy_import_records
       (user_id, source, source_key, status, target_contact_id, target_entity_id, reason)
     VALUES ($1, 'local_vault', $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, source, source_key) DO UPDATE SET
       status = EXCLUDED.status,
       target_contact_id = EXCLUDED.target_contact_id,
       target_entity_id = EXCLUDED.target_entity_id,
       reason = EXCLUDED.reason,
       updated_at = now()`,
    [args.userId, args.sourceKey, args.status, args.contactId, args.entityId, args.reason],
  )
}

export const localMigrationRoutes = new Hono<AppEnv>()

localMigrationRoutes.use('*', requireAuth)

localMigrationRoutes.post('/contacts', async (c) => {
  const userId = userIdOf(c)
  const body = contactsBodySchema.parse(await c.req.json())
  const items: Array<{ localId: string; cloudId: string; status: 'imported' | 'existing' }> = []

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const item of body.items) {
      const externalId = `legacy-local:${item.localId}`
      const result = await client.query<{ id: string; inserted: boolean }>(
        `INSERT INTO contacts (user_id, external_id, display_name, remark, source, metadata)
         VALUES ($1, $2, $3, $4, 'legacy-local', $5)
         ON CONFLICT (user_id, external_id, source) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           remark = COALESCE(EXCLUDED.remark, contacts.remark),
           metadata = contacts.metadata || EXCLUDED.metadata,
           updated_at = now()
         RETURNING id, (xmax = 0) AS inserted`,
        [
          userId,
          externalId,
          item.displayName,
          item.note ?? null,
          JSON.stringify({ legacyLocalId: item.localId, platform: item.platform ?? null }),
        ],
      )
      const row = result.rows[0]
      if (!row) continue
      const status = row.inserted ? 'imported' : 'existing'
      await recordMigrated(client, {
        userId,
        sourceKey: `contact:${item.localId}`,
        status,
        contactId: row.id,
        entityId: row.id,
        reason: null,
      })
      items.push({ localId: item.localId, cloudId: row.id, status })
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }

  await recordAudit({
    userId,
    action: 'local_migration.contacts',
    entity: 'contacts',
    metadata: { received: body.items.length, imported: items.filter((i) => i.status === 'imported').length },
    ip: requestIp(c),
  })
  return c.json(ok({ items }))
})

localMigrationRoutes.post('/conversations', async (c) => {
  const userId = userIdOf(c)
  const body = conversationsBodySchema.parse(await c.req.json())
  const items: Array<{ localId: string; cloudId: string; status: 'imported' | 'existing' }> = []

  for (const contactId of [...new Set(body.items.map((item) => item.contactId))]) {
    await assertContactOwned(userId, contactId)
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const item of body.items) {
      const externalId = `legacy-local:${item.localId}`
      const result = await client.query<{ id: string; inserted: boolean }>(
        `INSERT INTO conversations (user_id, contact_id, external_id, title, kind, metadata)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
           contact_id = COALESCE(EXCLUDED.contact_id, conversations.contact_id),
           title = EXCLUDED.title,
           kind = EXCLUDED.kind,
           metadata = conversations.metadata || EXCLUDED.metadata,
           updated_at = now()
         RETURNING id, (xmax = 0) AS inserted`,
        [
          userId,
          item.contactId,
          externalId,
          item.title,
          item.isGroup ? 'group' : 'direct',
          JSON.stringify({ source: 'legacy-local', legacyLocalId: item.localId }),
        ],
      )
      const row = result.rows[0]
      if (!row) continue
      const status = row.inserted ? 'imported' : 'existing'
      await recordMigrated(client, {
        userId,
        sourceKey: `conversation:${item.localId}`,
        status,
        contactId: item.contactId,
        entityId: row.id,
        reason: null,
      })
      items.push({ localId: item.localId, cloudId: row.id, status })
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }

  await recordAudit({
    userId,
    action: 'local_migration.conversations',
    entity: 'conversations',
    metadata: { received: body.items.length },
    ip: requestIp(c),
  })
  return c.json(ok({ items }))
})

localMigrationRoutes.post('/messages', async (c) => {
  const userId = userIdOf(c)
  const body = messagesBodySchema.parse(await c.req.json())

  const pairs = new Map<string, string>()
  for (const item of body.items) pairs.set(item.conversationId, item.contactId)
  for (const [conversationId, contactId] of pairs) {
    await assertConversationOwned(userId, conversationId, contactId)
  }

  let imported = 0
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const item of body.items) {
      const result = await client.query(
        `INSERT INTO messages
           (user_id, conversation_id, external_id, sender_id, sender_name, sender_is_self,
            kind, content, sent_at, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (user_id, conversation_id, external_id)
           WHERE external_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          userId,
          item.conversationId,
          `legacy-local:${item.localId}`,
          item.senderKeyHash ?? null,
          item.senderName ?? (item.isSelf ? '我' : '对方'),
          item.isSelf,
          item.kind,
          encryptText(item.text),
          item.sentAt,
          JSON.stringify({
            source: 'legacy-local',
            legacyLocalId: item.localId,
            ...(item.quote ? { quote: item.quote } : {}),
            ...(item.mediaLabel ? { mediaLabel: item.mediaLabel } : {}),
          }),
        ],
      )
      if (result.rows.length > 0) imported += 1
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }

  const result = {
    received: body.items.length,
    imported,
    duplicates: body.items.length - imported,
  }
  await recordAudit({
    userId,
    action: 'local_migration.messages',
    entity: 'messages',
    metadata: result,
    ip: requestIp(c),
  })
  return c.json(ok(result))
})

localMigrationRoutes.post('/reports', async (c) => {
  const userId = userIdOf(c)
  const body = reportsBodySchema.parse(await c.req.json())
  const items: Array<{
    localId: string
    cloudId: string
    status: 'imported' | 'existing'
    contactId: string | null
  }> = []

  for (const contactId of [
    ...new Set(body.items.map((item) => item.contactId).filter((id): id is string => Boolean(id))),
  ]) {
    await assertContactOwned(userId, contactId)
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const item of body.items) {
      const legacyKey = `legacy-local:${item.localId}`
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO relationship_reports
           (user_id, contact_id, conversation_id, title, content, model_provider, model_name,
            status, report_kind, legacy_source_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', 'single', $8, COALESCE($9, now()))
         ON CONFLICT (user_id, legacy_source_key)
           WHERE legacy_source_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          userId,
          item.contactId ?? null,
          item.conversationId ?? null,
          item.title,
          encryptJson(item.content),
          item.provider ?? null,
          item.model ?? null,
          legacyKey,
          item.createdAt ?? null,
        ],
      )
      let reportId = inserted.rows[0]?.id ?? null
      let status: 'imported' | 'existing' = 'imported'
      if (!reportId) {
        const existing = await client.query<{ id: string }>(
          'SELECT id FROM relationship_reports WHERE user_id = $1 AND legacy_source_key = $2',
          [userId, legacyKey],
        )
        reportId = existing.rows[0]?.id ?? null
        status = 'existing'
      }
      if (!reportId) continue
      await recordMigrated(client, {
        userId,
        sourceKey: `report:${item.localId}`,
        status,
        contactId: item.contactId ?? null,
        entityId: reportId,
        reason: null,
      })
      items.push({
        localId: item.localId,
        cloudId: reportId,
        status,
        contactId: item.contactId ?? null,
      })
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }

  await recordAudit({
    userId,
    action: 'local_migration.reports',
    entity: 'relationship_reports',
    metadata: { received: body.items.length },
    ip: requestIp(c),
  })
  return c.json(ok({ items }))
})
