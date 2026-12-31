import { matchesConversation, matchesMessage } from '../conversations/identity.js'
import { Hono } from 'hono'
import { z } from 'zod'

import { config } from '../../config.js'
import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { decryptText, encryptText } from '../../lib/data-crypto.js'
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
    conversationKind: r.conversation_kind ?? null,
    platform: r.platform ?? null,
    senderId: r.sender_id,
    senderName: r.sender_name,
    senderIsSelf: r.sender_is_self,
    kind: r.kind,
    content: decryptText(r.content as string | null),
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

const exportQuery = z.object({
  contactId: z.uuid(),
  start: z.iso.datetime().optional(),
  end: z.iso.datetime().optional(),
  snapshot: z.iso.datetime().optional(),
  afterAt: z.iso.datetime().optional(),
  afterId: z.uuid().optional(),
  excludeSystem:z.literal('1').optional(),countOnly:z.literal('1').optional(),
}).refine(({ afterAt, afterId, snapshot }) => (!afterAt && !afterId) || Boolean(afterAt && afterId && snapshot), {
  message: '导出分页参数不完整',
})

messageRoutes.get('/export-page', async (c) => {
  const input = exportQuery.parse(c.req.query())
  if (input.start && input.end && Date.parse(input.start) > Date.parse(input.end)) {
    throw new AppError(errorCodes.validation, '开始时间不能晚于结束时间')
  }
  const userId = userIdOf(c)
  const contact = await pool.query<{ source: string; external_id: string | null; display_name: string; now: string }>(
    `SELECT source, external_id, display_name, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now
     FROM contacts WHERE id = $1 AND user_id = $2`, [input.contactId, userId],
  )
  const owner = contact.rows[0]
  if (!owner) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
  if (owner.source === 'qq' && !config.localMode) {
    throw new AppError(errorCodes.forbidden, 'QQ 聊天记录只能通过本机 Relation 导出', 403)
  }
  const ownerKey = owner.source === 'qq' || owner.source==='wechat' ? owner.external_id : null
  if (owner.source === 'qq' && !/^qq:[1-9]\d{4,19}:(?:private:[a-zA-Z0-9_-]{1,128}|group:[1-9]\d{4,19})$/.test(ownerKey ?? '')) {
    throw new AppError(errorCodes.validation, 'QQ 会话缺少有效的账号和会话标识，无法导出')
  }

  // Fixed insert cutoff; stable (time, id) cursor with full database timestamp precision.
  const snapshot = input.snapshot ?? owner.now
  const pageSize = 200
  const filter = `FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id
     WHERE m.user_id=$1 AND c.contact_id=$2 AND m.created_at <= $3::timestamptz
     AND ($4::timestamptz IS NULL OR m.sent_at >= $4::timestamptz)
     AND ($5::timestamptz IS NULL OR m.sent_at <= $5::timestamptz)
     AND ($6::text IS NULL OR c.external_id=$6::text)
     AND ($7::boolean=false OR m.kind<>'system')`
  const values=[userId,input.contactId,snapshot,input.start??null,input.end??null,ownerKey,!!input.excludeSystem]
  if(input.countOnly){
    const counts=await pool.query('SELECT count(*) AS count '+filter,values)
    return c.json(ok({count:Number(counts.rows[0]?.count),snapshot}))
  }
  const result = await pool.query<Record<string, unknown> & { id: string; cursor_at: string }>(
    `SELECT m.id, m.external_id, m.sender_id, m.sender_name, m.sender_is_self,
            m.kind, m.content, m.sent_at, m.metadata,c.kind AS conversation_kind, c.external_id AS source_conversation_id, c.title,
            to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
     ${filter} AND ($8::timestamptz IS NULL OR (m.sent_at,m.id)>($8::timestamptz,$9::uuid))
     ORDER BY m.sent_at,m.id LIMIT $10`,
     [...values,input.afterAt??null,input.afterId??null,pageSize+1],
  )
  const rows = result.rows.slice(0, pageSize)
  if(rows.some(r=>!matchesConversation(owner.source,owner.external_id,r.source_conversation_id,r.conversation_kind)
    ||!matchesMessage(owner.source,r.source_conversation_id,r.external_id,r.metadata as Record<string,unknown>))){
    throw new AppError(errorCodes.validation,'会话或消息归属不一致，已停止导出')
  }
  const last = rows.at(-1)
  c.header('Cache-Control', 'no-store')
  return c.json(ok({
    contact: { source: owner.source, externalId: owner.external_id, name: owner.display_name },
    items: rows.map((row) => ({
      externalId: row.external_id??('saved-'+row.id), conversationExternalId: row.source_conversation_id,
      conversationTitle: row.title, senderId: row.sender_id, senderName: row.sender_name,
      senderIsSelf: row.sender_is_self, kind: row.kind, content: decryptText(row.content as string | null),
      sentAt: row.cursor_at, metadata: row.metadata,
    })),
    next: result.rows.length > pageSize && last ? { snapshot, afterAt: last.cursor_at, afterId: last.id } : null,
  }))
})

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
    const owner = z.uuid().optional().parse(c.req.query('contactId'))
    const session = z.uuid().optional().parse(c.req.query('conversationId'))
    const result = await pool.query(
      `SELECT m.id, m.external_id, m.conversation_id, c.contact_id, c.kind AS conversation_kind,
              ct.source AS platform, ct.external_id AS owner_key,c.external_id AS conversation_key,
              ct.display_name AS contact_name, m.sender_id, m.sender_name,
              m.sender_is_self, m.kind, m.content, m.media_url, m.sent_at, m.seq,
              m.metadata, m.created_at
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id AND c.user_id=m.user_id
       JOIN contacts ct ON ct.id = c.contact_id AND ct.user_id=m.user_id
       WHERE m.user_id = $1 AND m.id = ANY($2::uuid[]) AND ($3::uuid IS NULL OR c.contact_id=$3)
         AND ($4::uuid IS NULL OR c.id=$4)
       ORDER BY m.sent_at ASC, m.seq ASC NULLS LAST`,
      [userId, ids, owner ?? null, session ?? null],
    )
    const verified = result.rows.filter((r) => {
      if (!matchesConversation(r.platform, r.owner_key, r.conversation_key, r.conversation_kind)) return false
      return matchesMessage(r.platform, r.conversation_key, r.external_id, r.metadata)
    })
    const found = new Set(verified.map((row) => (row as { id: string }).id))
    return c.json(
      ok({
        items: verified.map(rowToMessage),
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
  const order = c.req.query('order') === 'desc' ? 'DESC' : 'ASC'
  const keyword = (c.req.query('q') ?? '').trim().slice(0, 80)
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
  const orderSql =
    order === 'DESC'
      ? 'ORDER BY m.sent_at DESC, m.seq DESC NULLS LAST, m.id DESC'
      : 'ORDER BY m.sent_at ASC, m.seq ASC NULLS LAST, m.id ASC'

  if (keyword) {
    const scan = await pool.query(
      `SELECT m.id, m.external_id, m.conversation_id, c.contact_id,c.kind AS conversation_kind, m.sender_id, m.sender_name,
              m.sender_is_self, m.kind, m.content, m.media_url, m.sent_at, m.seq,
              m.metadata, m.created_at
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id AND c.user_id=m.user_id
       WHERE ${where.join(' AND ')}
       ${orderSql}`,
      params,
    )
    const needle = keyword.toLowerCase()
    const matched = scan.rows
      .map(rowToMessage)
      .filter((item) => {
        const hay = `${item.senderName ?? ''} ${item.content ?? ''}`.toLowerCase()
        return hay.includes(needle)
      })
    return c.json(ok({ items: matched.slice(offset, offset + limit), total: matched.length }))
  }

  params.push(limit, offset)

  const result = await pool.query(
    `SELECT m.id, m.external_id, m.conversation_id, c.contact_id,c.kind AS conversation_kind, m.sender_id, m.sender_name,
            m.sender_is_self, m.kind, m.content, m.media_url, m.sent_at, m.seq,
            m.metadata, m.created_at,
            count(*) OVER() AS total_count
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id AND c.user_id=m.user_id
     WHERE ${where.join(' AND ')}
     ${orderSql}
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
  const body = messageSchema.parse(await c.req.json())
  await assertConversationOwned(conversationId, userIdOf(c), [body])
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
      encryptText(body.content ?? null),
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
  const body = batchSchema.parse(await c.req.json())
  await assertConversationOwned(conversationId, userIdOf(c), body.messages)

  const client = await pool.connect()
  let inserted = 0
  try {
    await client.query('BEGIN')
    // Backfilled messages may predate the last import. Compare IDs inside
    // this conversation, leaving the unique constraint as the final guard.
    const known=await client.query<{external_id:string}>(
      'SELECT external_id FROM messages WHERE user_id=$1 AND conversation_id=$2 AND external_id=ANY($3::text[])',
      [userIdOf(c),conversationId,body.messages.flatMap(m=>m.externalId?[m.externalId]:[])])
    const saved=new Set(known.rows.map(row=>row.external_id))
    for (const m of body.messages) {
      if(m.externalId && saved.has(m.externalId))continue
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
          encryptText(m.content ?? null),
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

async function assertConversationOwned(conversationId: string, userId: string, messages?: z.infer<typeof messageSchema>[]) {
  const { rows: [owner] } = await pool.query(
    `SELECT v.kind, v.external_id, v.contact_id, ct.source, ct.external_id AS owner_key
     FROM conversations v LEFT JOIN contacts ct ON ct.id=v.contact_id AND ct.user_id=v.user_id
     WHERE v.id=$1 AND v.user_id=$2`, [conversationId, userId])
  if (!owner) throw new AppError(errorCodes.notFound, '会话不存在', 404)
  if (messages && ((owner.contact_id && !owner.source) ||
      !matchesConversation(owner.source, owner.owner_key, owner.external_id, owner.kind) ||
      messages.some(m => !matchesMessage(owner.source, owner.external_id, m.externalId, m.metadata)))) {
    throw new AppError(errorCodes.conflict, '消息与原会话来源不一致，请核对联系人和会话。', 409)
  }
}
