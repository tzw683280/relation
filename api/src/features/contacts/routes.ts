import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { isWechatImportableExternalId } from '../wechat/scope.js'

const createSchema = z.object({
  externalId: z.string().min(1).max(200),
  displayName: z.string().trim().min(1).max(200),
  remark: z.string().max(500).nullish(),
  avatarUrl: z.string().max(2000).nullish(),
  source: z.string().max(50).default('wechat'),
  metadata: z.record(z.string(), z.unknown()).default({}),
})

const updateSchema = createSchema.partial()

function rowToContact(r: Record<string, unknown>) {
  return {
    id: r.id,
    externalId: r.external_id,
    displayName: r.display_name,
    remark: r.remark,
    avatarUrl: r.avatar_url,
    source: r.source,
    metadata: r.metadata,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export const contactRoutes = new Hono<AppEnv>()

contactRoutes.use('*', requireAuth)

contactRoutes.get('/', async (c) => {
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 500)
  const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0)
  const result = await pool.query(
    `SELECT id, external_id, display_name, remark, avatar_url, source, metadata, created_at, updated_at
     FROM contacts WHERE user_id = $1
     ORDER BY updated_at DESC LIMIT $2 OFFSET $3`,
    [userIdOf(c), limit, offset],
  )
  return c.json(ok({ items: result.rows.map(rowToContact) }))
})

/**
 * 联系人总览：一次返回联系人、会话、消息量与报告状态，
 * 供联系人页展示真实导入数据，避免逐条请求。
 */
contactRoutes.get('/overview', async (c) => {
  const userId = userIdOf(c)
  const [contactRows, conversationRows, messageRows, reportRows] = await Promise.all([
    pool.query(
      `SELECT id, external_id, display_name, remark, avatar_url, source, metadata, created_at, updated_at
       FROM contacts WHERE user_id = $1 ORDER BY updated_at DESC`,
      [userId],
    ),
    pool.query<{ id: string; contact_id: string | null; kind: string; title: string }>(
      `SELECT id, contact_id, kind, title FROM conversations WHERE user_id = $1`,
      [userId],
    ),
    pool.query<{ conversation_id: string; count: string; last_at: string | null }>(
      `SELECT conversation_id, count(*)::text AS count, max(sent_at) AS last_at
       FROM messages WHERE user_id = $1 GROUP BY conversation_id`,
      [userId],
    ),
    pool.query<{ contact_id: string | null; count: string }>(
      `SELECT contact_id, count(*)::text AS count FROM relationship_reports
       WHERE user_id = $1 AND status = 'completed' GROUP BY contact_id`,
      [userId],
    ),
  ])

  const conversationsByContact = new Map<string, Array<{ id: string; kind: string; title: string }>>()
  for (const row of conversationRows.rows) {
    if (!row.contact_id) continue
    const list = conversationsByContact.get(row.contact_id) ?? []
    list.push({ id: row.id, kind: row.kind, title: row.title })
    conversationsByContact.set(row.contact_id, list)
  }
  const statsByConversation = new Map(
    messageRows.rows.map((row) => [row.conversation_id, { count: Number(row.count), lastAt: row.last_at }]),
  )
  const reportsByContact = new Map(
    reportRows.rows.map((row) => [row.contact_id, Number(row.count)]),
  )

  const items = contactRows.rows.map((row) => {
    const conversations = conversationsByContact.get(row.id as string) ?? []
    let messageCount = 0
    let lastMessageAt: string | null = null
    for (const conversation of conversations) {
      const stat = statsByConversation.get(conversation.id)
      if (!stat) continue
      messageCount += stat.count
      if (stat.lastAt && (!lastMessageAt || stat.lastAt > lastMessageAt)) lastMessageAt = stat.lastAt
    }
    const contact = rowToContact(row as Record<string, unknown>)
    return {
      ...contact,
      kind: conversations.some((conversation) => conversation.kind === 'group') ? 'group' : 'direct',
      conversationIds: conversations.map((conversation) => conversation.id),
      messageCount,
      lastMessageAt,
      reportCount: reportsByContact.get(row.id as string) ?? 0,
    }
  })
  return c.json(ok({ items }))
})

contactRoutes.post('/', async (c) => {
  const body = createSchema.parse(await c.req.json())
  if (body.source === 'wechat' && !isWechatImportableExternalId(body.externalId)) {
    throw new AppError(
      errorCodes.validation,
      '该微信账号不在允许导入的范围内（仅支持好友与微信群）',
    )
  }
  const result = await pool.query(
    `INSERT INTO contacts (user_id, external_id, display_name, remark, avatar_url, source, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id, external_id, source) DO UPDATE SET
       display_name = EXCLUDED.display_name,
       remark = COALESCE(EXCLUDED.remark, contacts.remark),
       avatar_url = COALESCE(EXCLUDED.avatar_url, contacts.avatar_url),
       metadata = contacts.metadata || EXCLUDED.metadata,
       updated_at = now()
     RETURNING id, external_id, display_name, remark, avatar_url, source, metadata, created_at, updated_at`,
    [
      userIdOf(c),
      body.externalId,
      body.displayName,
      body.remark ?? null,
      body.avatarUrl ?? null,
      body.source,
      JSON.stringify(body.metadata),
    ],
  )
  return c.json(ok({ item: rowToContact(result.rows[0] as Record<string, unknown>) }), 201)
})

contactRoutes.get('/:id', async (c) => {
  const result = await pool.query(
    `SELECT id, external_id, display_name, remark, avatar_url, source, metadata, created_at, updated_at
     FROM contacts WHERE id = $1 AND user_id = $2`,
    [c.req.param('id'), userIdOf(c)],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
  return c.json(ok({ item: rowToContact(row as Record<string, unknown>) }))
})

contactRoutes.patch('/:id', async (c) => {
  const body = updateSchema.parse(await c.req.json())
  const result = await pool.query(
    `UPDATE contacts SET
       external_id = COALESCE($3, external_id),
       display_name = COALESCE($4, display_name),
       remark = COALESCE($5, remark),
       avatar_url = COALESCE($6, avatar_url),
       source = COALESCE($7, source),
       metadata = COALESCE($8, metadata),
       updated_at = now()
     WHERE id = $1 AND user_id = $2
     RETURNING id, external_id, display_name, remark, avatar_url, source, metadata, created_at, updated_at`,
    [
      c.req.param('id'),
      userIdOf(c),
      body.externalId ?? null,
      body.displayName ?? null,
      body.remark ?? null,
      body.avatarUrl ?? null,
      body.source ?? null,
      body.metadata ? JSON.stringify(body.metadata) : null,
    ],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
  return c.json(ok({ item: rowToContact(row as Record<string, unknown>) }))
})

contactRoutes.delete('/:id', async (c) => {
  const result = await pool.query(
    'DELETE FROM contacts WHERE id = $1 AND user_id = $2 RETURNING id',
    [c.req.param('id'), userIdOf(c)],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
  return c.json(ok({ success: true }))
})
