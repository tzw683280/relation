import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

const messageSchema = z.object({
  externalId: z.string().max(200).nullish(),
  senderId: z.string().max(200).nullish(),
  senderName: z.string().max(200).nullish(),
  senderIsSelf: z.boolean().default(false),
  kind: z.string().max(50).default('text'),
  content: z.string().nullish(),
  mediaUrl: z.string().max(2000).nullish(),
  sentAt: z.coerce.date(),
  seq: z.coerce.number().int().nullish(),
  metadata: z.record(z.string(), z.unknown()).default({}),
})

const batchSchema = z.object({
  messages: z.array(messageSchema).min(1).max(2000),
})

function rowToMessage(r: Record<string, unknown>) {
  return {
    id: r.id,
    externalId: r.external_id,
    conversationId: r.conversation_id,
    contactId: r.contact_id ?? null,
    contactName: r.contact_name ?? null,
    senderId: r.sender_id,
    senderName: r.sender_name,
    senderIsSelf: r.sender_is_self,
    kind: r.kind,
    content: r.content,
    mediaUrl: r.media_url,
    sentAt: r.sent_at,
    seq: r.seq,
    metadata: r.metadata,
    createdAt: r.created_at,
  }
}

const SELECT_COLS =
  'id, external_id, conversation_id, sender_id, sender_name, sender_is_self, kind, content, media_url, sent_at, seq, metadata, created_at'

export const messageRoutes = new Hono<AppEnv>()

messageRoutes.use('*', requireAuth)

// 按消息 ID 批量回查证据：只返回当前用户拥有的消息，缺失的 ID 明确列出。
messageRoutes.get('/', async (c) => {
  const userId = userIdOf(c)
  const idsParam = c.req.query('ids')
  if (idsParam) {
    const ids = [...new Set(idsParam.split(',').map((item) => item.trim()).filter(Boolean))]
    if (ids.length === 0 || ids.length > 200) {
      throw new AppError(errorCodes.validation, '一次最多回查 200 条证据消息')
    }
    if (!ids.every((id) => z.string().uuid().safeParse(id).success)) {
      throw new AppError(errorCodes.validation, '证据消息 ID 格式不正确')
    }
    const result = await pool.query(
      `SELECT m.id, m.external_id, m.conversation_id, c.contact_id,
              ct.display_name AS contact_name, m.sender_id, m.sender_name,
              m.sender_is_self, m.kind, m.content, m.media_url, m.sent_at, m.seq,
              m.metadata, m.created_at
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN contacts ct ON ct.id = c.contact_id
       WHERE m.user_id = $1 AND m.id = ANY($2::uuid[])
       ORDER BY m.sent_at ASC, m.seq ASC NULLS LAST`,
      [userId, ids],
    )
    const found = new Set(result.rows.map((row) => (row as { id: string }).id))
    return c.json(
      ok({
        items: result.rows.map(rowToMessage),
        missingIds: ids.filter((id) => !found.has(id)),
      }),
    )
  }

  const conversationId = c.req.query('conversationId')
  const contactId = c.req.query('contactId')
  if (!conversationId && !contactId) {
    throw new AppError(errorCodes.validation, '缺少 conversationId 或 contactId 参数')
  }

  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 500)
  const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0)
  const start = c.req.query('start') ? new Date(c.req.query('start') as string) : null
  const end = c.req.query('end') ? new Date(c.req.query('end') as string) : null
  if (start && Number.isNaN(start.getTime())) throw new AppError(errorCodes.validation, 'start 时间格式不正确')
  if (end && Number.isNaN(end.getTime())) throw new AppError(errorCodes.validation, 'end 时间格式不正确')

  const where: string[] = ['m.user_id = $1']
  const params: unknown[] = [userId]
  if (conversationId) {
    await assertConversationOwned(conversationId, userId)
    params.push(conversationId)
    where.push(`m.conversation_id = $${params.length}`)
  }
  if (contactId) {
    params.push(contactId)
    where.push(`c.contact_id = $${params.length}`)
  }
  if (start) {
    params.push(start)
    where.push(`m.sent_at >= $${params.length}`)
  }
  if (end) {
    params.push(end)
    where.push(`m.sent_at <= $${params.length}`)
  }
  params.push(limit, offset)

  const result = await pool.query(
    `SELECT m.id, m.external_id, m.conversation_id, m.sender_id, m.sender_name,
            m.sender_is_self, m.kind, m.content, m.media_url, m.sent_at, m.seq,
            m.metadata, m.created_at,
            count(*) OVER() AS total_count
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE ${where.join(' AND ')}
     ORDER BY m.sent_at ASC, m.seq ASC NULLS LAST
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  const total = result.rows[0] ? Number((result.rows[0] as { total_count: string }).total_count) : 0
  return c.json(ok({ items: result.rows.map(rowToMessage), total }))
})

// 单条新增（导入场景通常走 batch）
messageRoutes.post('/', async (c) => {
  const conversationId = c.req.query('conversationId')
  if (!conversationId) throw new AppError(errorCodes.validation, '缺少 conversationId 参数')
  await assertConversationOwned(conversationId, userIdOf(c))
  const body = messageSchema.parse(await c.req.json())
  const result = await pool.query(
    `INSERT INTO messages (user_id, conversation_id, external_id, sender_id, sender_name, sender_is_self, kind, content, media_url, sent_at, seq, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (user_id, conversation_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
     RETURNING ${SELECT_COLS}`,
    [
      userIdOf(c),
      conversationId,
      body.externalId ?? null,
      body.senderId ?? null,
      body.senderName ?? null,
      body.senderIsSelf,
      body.kind,
      body.content ?? null,
      body.mediaUrl ?? null,
      body.sentAt,
      body.seq ?? null,
      JSON.stringify(body.metadata),
    ],
  )
  const row = result.rows[0]
  if (!row) {
    // 已存在同一条外部消息：视为幂等成功。
    return c.json(ok({ duplicate: true }), 200)
  }
  return c.json(ok({ item: rowToMessage(row as Record<string, unknown>) }), 201)
})

// 批量导入：单事务写入；同会话重复 externalId 自动跳过，返回真实写入条数。
messageRoutes.post('/batch', async (c) => {
  const conversationId = c.req.query('conversationId')
  if (!conversationId) throw new AppError(errorCodes.validation, '缺少 conversationId 参数')
  await assertConversationOwned(conversationId, userIdOf(c))
  const body = batchSchema.parse(await c.req.json())

  const client = await pool.connect()
  let inserted = 0
  try {
    await client.query('BEGIN')
    for (const m of body.messages) {
      const result = await client.query(
        `INSERT INTO messages (user_id, conversation_id, external_id, sender_id, sender_name, sender_is_self, kind, content, media_url, sent_at, seq, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (user_id, conversation_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          userIdOf(c),
          conversationId,
          m.externalId ?? null,
          m.senderId ?? null,
          m.senderName ?? null,
          m.senderIsSelf,
          m.kind,
          m.content ?? null,
          m.mediaUrl ?? null,
          m.sentAt,
          m.seq ?? null,
          JSON.stringify(m.metadata),
        ],
      )
      inserted += result.rowCount ?? 0
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
  return c.json(ok({ success: true, count: inserted, received: body.messages.length }), 201)
})

messageRoutes.delete('/:id', async (c) => {
  const result = await pool.query(
    'DELETE FROM messages WHERE id = $1 AND user_id = $2 RETURNING id',
    [c.req.param('id'), userIdOf(c)],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '消息不存在', 404)
  return c.json(ok({ success: true }))
})

async function assertConversationOwned(conversationId: string, userId: string): Promise<void> {
  const result = await pool.query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2', [
    conversationId,
    userId,
  ])
  if (result.rows.length === 0) {
    throw new AppError(errorCodes.notFound, '会话不存在', 404)
  }
}
