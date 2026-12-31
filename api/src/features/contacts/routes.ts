import { matchesConversation, platformKind } from '../conversations/identity.js'
import {markSourcePresence, syncProfiles} from './sync.js'
import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { requestIp } from '../../lib/audit.js'
import { deleteContact } from '../../lib/data-deletion.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { accountViewSql, contactAccountSql, platformOfQuery, platformSources } from '../../lib/platform.js'
import { isWechatImportableExternalId } from '../wechat/scope.js'
import {
  createAvatarResolver,
  normalizeQqAvatarUrl,
  type AvatarContactInput,
} from './avatars.js'

const createSchema = z.object({
  externalId: z.string().min(1).max(200),
  displayName: z.string().trim().min(1).max(200),
  remark: z.string().max(500).nullish(),
  avatarUrl: z.string().max(2000).nullish(),
  source: z.string().max(50).default('wechat'),
  metadata: z.record(z.string(), z.unknown()).default({}),
})

const updateSchema = createSchema.partial()

const repairSchema = z.object({
  platform: z.enum(['wechat', 'qq']).optional(),
  view: z.string().optional(),
  /** 本机助手读到的真实头像；用于补全微信等无法从缓存推导的平台。 */
  hints: z
    .array(
      z.object({
        source: z.string().max(50).optional(),
        externalId: z.string().min(1).max(200),
        avatarUrl: z.string().min(1).max(2000),
      }),
    )
    .max(5000)
    .optional(),
})

type AvatarKind = 'qqPrivate' | 'qqGroup' | 'wechatDirect' | 'wechatGroup' | 'other'

function avatarKindOf(source: string, externalId: string): AvatarKind {
  if (source === 'qq') return /:group:/.test(externalId) ? 'qqGroup' : 'qqPrivate'
  if (source === 'wechat' || source === 'file') {
    return externalId.endsWith('@chatroom') ? 'wechatGroup' : 'wechatDirect'
  }
  return 'other'
}

function rowToContact(r: Record<string, unknown>) {
  return {
    id: r.id,
    externalId: r.external_id,
    displayName: r.display_name,
    remark: r.remark,
    // 历史库里可能仍是 `/api/v1/qq-assets/<uin>/<file>`，返回时内存转换为不透明地址。
    avatarUrl: normalizeQqAvatarUrl(r.avatar_url as string | null),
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
  const platform = platformOfQuery(c.req.query('platform'))
  const params: unknown[] = [userIdOf(c)]
  let where = 'user_id = $1'
  if (platform) {
    params.push(platformSources(platform))
    where += ` AND source = ANY($${params.length})`
  }
  params.push(limit, offset)
  const result = await pool.query(
    `SELECT id, external_id, display_name, remark, avatar_url, source, metadata, created_at, updated_at
     FROM contacts WHERE ${where}
     ORDER BY updated_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  return c.json(ok({ items: result.rows.map(rowToContact) }))
})

/**
 * 联系人总览：一次返回联系人、会话、消息量与报告状态，
 * 供联系人页展示真实导入数据，避免逐条请求。
 */
contactRoutes.get('/overview', async (c) => {
  const userId = userIdOf(c)
  const platform = platformOfQuery(c.req.query('platform'))
  const view = c.req.query('view')
  const selected = z.uuid().optional().parse(c.req.query('contactId'))
  const contactParams: unknown[] = [userId]
  let contactWhere = 'user_id = $1'
  if (selected) { contactParams.push(selected); contactWhere += " AND id = $2" }
  if (view !== undefined) {
    contactWhere += ' AND ' + accountViewSql(platform, view, contactParams)
  } else if (platform) {
    contactParams.push(platformSources(platform))
    contactWhere += ` AND source = ANY($${contactParams.length})`
  }
  const contactRows = await pool.query(
    `SELECT id, external_id, display_name, remark, avatar_url, source, metadata, created_at, updated_at
     FROM contacts ct WHERE ${contactWhere} ORDER BY updated_at DESC`,
    contactParams,
  )
  if (!contactRows.rows.length) return c.json(ok({ items: [], scoped: view !== undefined }))
  const owners = contactRows.rows.map(row => row.id)
  const [conversationRows, messageRows, reportRows] = await Promise.all([
    pool.query<{ id: string; contact_id: string | null; kind: string; external_id: string | null; title: string }>(
      `SELECT id, contact_id, kind, external_id, title FROM conversations WHERE user_id = $1 AND contact_id=ANY($2::uuid[])`,
      [userId, owners],
    ),
    pool.query<{ conversation_id: string; count: string; last_at: string | null }>(
      `SELECT conversation_id, count(*)::text AS count, max(sent_at) AS last_at
       FROM messages WHERE user_id = $1 AND conversation_id IN
       (SELECT id FROM conversations WHERE user_id=$1 AND contact_id=ANY($2::uuid[])) GROUP BY conversation_id`,
      [userId, owners],
    ),
    pool.query<{ contact_id: string | null; count: string }>(
      `SELECT contact_id, count(*)::text AS count FROM relationship_reports
       WHERE user_id = $1 AND status = 'completed' AND contact_id=ANY($2::uuid[]) GROUP BY contact_id`,
      [userId, owners],
    ),
  ])

  const conversationsByContact = new Map<string, Array<{ id: string; kind: string; external_id: string | null; title: string }>>()
  for (const row of conversationRows.rows) {
    if (!row.contact_id) continue
    const list = conversationsByContact.get(row.contact_id) ?? []
    list.push({ id: row.id, external_id: row.external_id, kind: row.kind, title: row.title })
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
      kind: platformKind(contact.source, contact.externalId) ?? conversations[0]?.kind ?? 'direct',
      needsReview: conversations.some((v) => !matchesConversation(contact.source, contact.externalId, v.external_id, v.kind)
        || v.kind !== conversations[0]?.kind),
      conversationIds: conversations.map((conversation) => conversation.id),
      messageCount,
      lastMessageAt,
      reportCount: reportsByContact.get(row.id as string) ?? 0,
    }
  })
  return c.json(ok({ items, scoped: view !== undefined }))
})

contactRoutes.get('/source-accounts', async (c) => {
  const platform = platformOfQuery(c.req.query('platform'))
  if (!platform) throw new AppError(errorCodes.validation, '请选择平台')
  const { rows } = await pool.query<{ account: string | null }>(
    `SELECT DISTINCT ${contactAccountSql} AS account FROM contacts ct
     WHERE ct.user_id=$1 AND ct.source=$2 ORDER BY account`,
    [userIdOf(c), platform],
  )
  return c.json(ok({ accounts: rows.flatMap(row => row.account ? [row.account] : []) }))
})

contactRoutes.post('/sync-profiles',async c=>c.json(ok(await syncProfiles(userIdOf(c),await c.req.json()))))
contactRoutes.post('/source-presence',async c=>c.json(ok(await markSourcePresence(userIdOf(c),await c.req.json()))))

contactRoutes.post('/', async (c) => {
  const body = createSchema.parse(await c.req.json())
  if (body.source === 'wechat' && !isWechatImportableExternalId(body.externalId)) {
    throw new AppError(
      errorCodes.validation,
      '该微信账号不在允许导入的范围内（仅支持好友与微信群）',
    )
  }
  // 所有创建入口共用同一套头像解析，避免手动导入有头像、自动补建没有头像。
  const avatarUrl = await createAvatarResolver().resolve({
    source: body.source,
    externalId: body.externalId,
    displayName: body.displayName,
    metadata: body.metadata,
    avatarUrl: body.avatarUrl ?? null,
  })
  const result = await pool.query(
    `INSERT INTO contacts (user_id, external_id, display_name, remark, avatar_url, source, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id, external_id, source) DO UPDATE SET
       display_name = CASE WHEN contacts.metadata->>'manualName'='true'
         OR (EXCLUDED.source='wechat' AND EXCLUDED.display_name IN (regexp_replace(EXCLUDED.external_id,'^wx:[^:]+:',''),
              regexp_replace(regexp_replace(EXCLUDED.external_id,'^wx:[^:]+:',''),'@chatroom$','')))
         THEN contacts.display_name ELSE EXCLUDED.display_name END,
       remark = CASE WHEN contacts.metadata->>'manualRemark'='true' OR (contacts.remark IS NOT NULL AND contacts.metadata->>'sourceRemark' IS DISTINCT FROM contacts.remark)
             THEN contacts.remark WHEN EXCLUDED.metadata->'sourceRemark'='null'::jsonb THEN NULL
             ELSE COALESCE(NULLIF(EXCLUDED.remark,''), contacts.remark) END,
       avatar_url = CASE WHEN contacts.metadata->>'manualAvatar'='true' THEN contacts.avatar_url ELSE COALESCE(EXCLUDED.avatar_url, contacts.avatar_url) END,
       metadata = contacts.metadata || EXCLUDED.metadata,
       updated_at = now()
     RETURNING id, external_id, display_name, remark, avatar_url, source, metadata, created_at, updated_at`,
    [
      userIdOf(c),
      body.externalId,
      body.displayName,
      body.remark ?? null,
      avatarUrl,
      body.source,
      JSON.stringify(body.metadata),
    ],
  )
  return c.json(ok({ item: rowToContact(result.rows[0] as Record<string, unknown>) }), 201)
})

/**
 * 历史联系人头像批量补全。
 *
 * 只更新 avatar_url，不新增、不删除联系人，保留 ID、平台标识、消息、报告与待办关联。
 * 修复缺失或失效引用；无法取得真实头像时保留原引用与占位，不凭猜测替换。
 */
contactRoutes.post('/repair-avatars', async (c) => {
  const userId = userIdOf(c)
  const body = repairSchema.parse(await c.req.json().catch(() => ({})))
  const params: unknown[] = [userId]
  let where = 'user_id = $1'
  if (body.view !== undefined) {
    where += ' AND ' + accountViewSql(body.platform ?? null, body.view, params)
  } else if (body.platform) {
    params.push(platformSources(body.platform))
    where += ` AND source = ANY($${params.length})`
  }
  const rows = await pool.query<{
    id: string
    external_id: string
    display_name: string
    avatar_url: string | null
    source: string
    metadata: Record<string, unknown> | null
  }>(
    `SELECT id, external_id, display_name, avatar_url, source, metadata
     FROM contacts ct WHERE ${where}`,
    params,
  )

  const hintsByKey = new Map<string, string>()
  for (const hint of body.hints ?? []) {
    hintsByKey.set(`${hint.source ?? 'wechat'}:${hint.externalId}`, hint.avatarUrl)
  }

  const resolver = createAvatarResolver()
  const repaired = { total: 0, qqPrivate: 0, qqGroup: 0, wechatDirect: 0, wechatGroup: 0, other: 0 }
  const updates: Array<{ id: string; avatarUrl: string | null }> = []
  let missingBefore = 0
  let invalidReferences = 0

  for (const row of rows.rows) {
    if (row.metadata?.manualAvatar)continue
    if (!row.avatar_url) missingBefore += 1
    const currentValid = await resolver.isValid(row.avatar_url)
    if (currentValid) continue
    if (row.avatar_url) invalidReferences += 1

    const boundAccount =
      row.source === 'wechat' && typeof row.metadata?.accountWxid === 'string'
        ? row.metadata.accountWxid
        : null
    const hint =
      hintsByKey.get(`${row.source}:${row.external_id}`) ??
      (boundAccount && !row.external_id.startsWith('wx:')
        ? hintsByKey.get(`wechat:wx:${boundAccount}:${row.external_id}`)
        : undefined)
    const input: AvatarContactInput = {
      source: row.source,
      externalId: row.external_id,
      displayName: row.display_name,
      metadata: row.metadata,
      avatarUrl: hint ?? row.avatar_url,
    }
    const resolved = await resolver.resolve(input)
    if (resolved) {
      updates.push({ id: row.id, avatarUrl: resolved })
      const kind = avatarKindOf(row.source, row.external_id)
      repaired.total += 1
      repaired[kind] += 1

    }
  }

  if (updates.length > 0) {
    const values: unknown[] = [userId]
    const tuples = updates.map((item) => {
      values.push(item.id, item.avatarUrl)
      return `($${values.length - 1}::uuid, $${values.length}::text)`
    })
    await pool.query(
      `UPDATE contacts AS c SET avatar_url = v.avatar_url, updated_at = now()
       FROM (VALUES ${tuples.join(',')}) AS v(id, avatar_url)
       WHERE c.id = v.id AND c.user_id = $1 AND c.metadata->>'manualAvatar' IS DISTINCT FROM 'true'`,
      values,
    )
  }

  const duplicateRows = await pool.query<{ source: string; display_name: string; count: string }>(
    `SELECT source, display_name, count(*)::text AS count FROM contacts
     WHERE user_id = $1 GROUP BY source, display_name HAVING count(*) > 1`,
    [userId],
  )

  const remainingMissing = missingBefore + invalidReferences - repaired.total
  return c.json(
    ok({
      scanned: rows.rows.length,
      missingBefore,
      invalidReferences,
      repaired,
      cleared: 0,
      remainingMissing: Math.max(remainingMissing, 0),
      duplicateNameGroups: duplicateRows.rows.map((row) => ({
        source: row.source,
        displayName: row.display_name,
        count: Number(row.count),
      })),
    }),
  )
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
       metadata = metadata || COALESCE($8::jsonb, '{}'::jsonb)
         || CASE WHEN $4::text IS NOT NULL THEN '{"manualName":true}'::jsonb ELSE '{}'::jsonb END
         || CASE WHEN $5::text IS NOT NULL THEN '{"manualRemark":true}'::jsonb ELSE '{}'::jsonb END
         || CASE WHEN $6::text IS NOT NULL THEN '{"manualAvatar":true}'::jsonb ELSE '{}'::jsonb END,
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
  const result = await deleteContact(userIdOf(c), c.req.param('id'), requestIp(c))
  return c.json(ok({ success: true, ...result }))
})
