import { matchesConversation } from './identity.js'
import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { requestIp } from '../../lib/audit.js'
import { deleteConversation } from '../../lib/data-deletion.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { platformOfQuery, platformSources } from '../../lib/platform.js'
import { isWechatImportableExternalId } from '../wechat/scope.js'

const createSchema = z.object({
  contactId: z.string().uuid().nullish(),
  externalId: z.string().max(200).nullish(),
  title: z.string().trim().min(1).max(200),
  kind: z.enum(['direct', 'group']).default('direct'),
  metadata: z.record(z.string(), z.unknown()).default({}),
})

const updateSchema = z.object({
  contactId: z.string().uuid().nullish(),
  title: z.string().trim().min(1).max(200).nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

function rowToConversation(r: Record<string, unknown>) {
  return {
    id: r.id,
    contactId: r.contact_id,
    externalId: r.external_id,
    title: r.title,
    kind: r.kind,
    metadata: r.metadata,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export const conversationRoutes = new Hono<AppEnv>()

conversationRoutes.use('*', requireAuth)

conversationRoutes.get('/', async (c) => {
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 500)
  const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0)
  const platform = platformOfQuery(c.req.query('platform'))
  const params: unknown[] = [userIdOf(c)]
  let where = 'c.user_id = $1'
  if (platform) {
    params.push(platformSources(platform))
    where += ` AND (c.contact_id IS NULL OR ct.source = ANY($${params.length}))`
  }
  params.push(limit, offset)
  const result = await pool.query(
    `SELECT c.id, c.contact_id, c.external_id, c.title, c.kind, c.metadata,
            c.created_at, c.updated_at
     FROM conversations c
     LEFT JOIN contacts ct ON ct.id = c.contact_id AND ct.user_id = c.user_id
     WHERE ${where}
     ORDER BY c.updated_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  return c.json(ok({ items: result.rows.map(rowToConversation) }))
})

conversationRoutes.post('/', async (c) => {
  const body = createSchema.parse(await c.req.json())
  if (
    body.metadata.source === 'wechat' &&
    body.externalId &&
    !isWechatImportableExternalId(body.externalId)
  ) {
    throw new AppError(
      errorCodes.validation,
      '该微信会话不在允许导入的范围内（仅支持好友私聊与微信群聊）',
    )
  }
  if (body.contactId) {
    const owner = await pool.query('SELECT id,source,external_id FROM contacts WHERE id = $1 AND user_id = $2', [
      body.contactId,
      userIdOf(c),
    ])
    if (owner.rows.length === 0) {
      throw new AppError(errorCodes.notFound, '关联的联系人不存在', 404)
    }
    const contact = owner.rows[0]!
    if (!matchesConversation(contact.source, contact.external_id, body.externalId, body.kind) ||
        (body.metadata.source && body.metadata.source !== contact.source)) {
      throw new AppError(errorCodes.conflict, '会话标识、类型或平台与联系人不一致，请核对来源。', 409)
    }
  }
  const result = await pool.query(
    `INSERT INTO conversations (user_id, contact_id, external_id, title, kind, metadata)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
       contact_id = COALESCE(EXCLUDED.contact_id, conversations.contact_id),
       title = EXCLUDED.title,
       kind = EXCLUDED.kind,
       metadata = conversations.metadata || EXCLUDED.metadata,
       updated_at = now()
     WHERE conversations.contact_id IS NOT DISTINCT FROM EXCLUDED.contact_id AND conversations.kind=EXCLUDED.kind
     RETURNING id, contact_id, external_id, title, kind, metadata, created_at, updated_at`,
    [
      userIdOf(c),
      body.contactId ?? null,
      body.externalId ?? null,
      body.title,
      body.kind,
      JSON.stringify(body.metadata),
    ],
  )
  if (!result.rows.length) throw new AppError(errorCodes.conflict, '已有会话归属冲突，未覆盖历史记录。', 409)
  return c.json(ok({ item: rowToConversation(result.rows[0] as Record<string, unknown>) }), 201)
})

conversationRoutes.get('/:id', async (c) => {
  const result = await pool.query(
    `SELECT id, contact_id, external_id, title, kind, metadata, created_at, updated_at
     FROM conversations WHERE id = $1 AND user_id = $2`,
    [c.req.param('id'), userIdOf(c)],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '会话不存在', 404)
  return c.json(ok({ item: rowToConversation(row as Record<string, unknown>) }))
})

conversationRoutes.patch('/:id', async (c) => {
  const body = updateSchema.parse(await c.req.json())
  if (body.contactId) {
    const { rows } = await pool.query(`SELECT ct.source,ct.external_id,cv.external_id AS key,cv.kind
      FROM conversations cv JOIN contacts ct ON ct.user_id=cv.user_id AND ct.id=$3
      WHERE cv.id=$1 AND cv.user_id=$2 AND (cv.contact_id IS NULL OR cv.contact_id=ct.id)`,
      [c.req.param('id'),userIdOf(c),body.contactId])
    const match = rows[0]
    if (!match || !matchesConversation(match.source, match.external_id, match.key, match.kind))
      throw new AppError(errorCodes.conflict, '不能将已有会话转移给其他联系人。', 409)
  }
  const result = await pool.query(
    `UPDATE conversations SET
       contact_id = COALESCE($3, contact_id),
       title = COALESCE($4, title),
       metadata = COALESCE($5, metadata),
       updated_at = now()
     WHERE id = $1 AND user_id = $2 AND ($3::uuid IS NULL OR contact_id IS NULL OR contact_id=$3)
     RETURNING id, contact_id, external_id, title, kind, metadata, created_at, updated_at`,
    [
      c.req.param('id'),
      userIdOf(c),
      body.contactId ?? null,
      body.title ?? null,
      body.metadata ? JSON.stringify(body.metadata) : null,
    ],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '会话不存在', 404)
  return c.json(ok({ item: rowToConversation(row as Record<string, unknown>) }))
})

conversationRoutes.delete('/:id', async (c) => {
  const result = await deleteConversation(userIdOf(c), c.req.param('id'), requestIp(c))
  return c.json(ok({ success: true, ...result }))
})
