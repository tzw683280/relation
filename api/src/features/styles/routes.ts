import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { decryptJson, encryptJson } from '../../lib/data-crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

/**
 * 人物表达风格档案（属于联系人长期档案的一部分，与关系状态分析分开保存）。
 * - 档案与版本历史保存在云端，刷新、重新登录或换浏览器后可以恢复；
 * - 只保存从真实聊天记录归纳出的表达特征与可回查消息 ID；
 * - 严格按用户与联系人隔离，不与其他联系人混用。
 */

const STYLE_COLS = `id, contact_id, contact_name, profile, source, version, provider, model,
  created_at, updated_at`

function rowToStyle(r: Record<string, unknown>) {
  return {
    id: r.id,
    contactId: r.contact_id,
    contactName: r.contact_name,
    profile: decryptJson(r.profile) ?? {},
    source: r.source ?? {},
    version: Number(r.version ?? 1),
    provider: r.provider ?? null,
    model: r.model ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

const saveSchema = z.object({
  contactName: z.string().trim().min(1).max(200),
  profile: z.record(z.string(), z.unknown()),
  source: z.record(z.string(), z.unknown()).default({}),
  provider: z.string().max(100).nullish(),
  model: z.string().max(200).nullish(),
  /** 本次真正参与风格归纳的消息 ID；只有成功保存档案后才写入覆盖。 */
  coveredMessageIds: z.array(z.string().uuid()).max(30_000).default([]),
})

async function assertContact(userId: string, contactId: string) {
  const contact = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
    contactId,
    userId,
  ])
  if (contact.rows.length === 0) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
}

export const styleRoutes = new Hono<AppEnv>()

styleRoutes.use('*', requireAuth)

/** 读取联系人的人物风格档案、历史版本与已覆盖消息数。 */
styleRoutes.get('/', async (c) => {
  const contactId = c.req.query('contactId')
  if (!contactId || !z.string().uuid().safeParse(contactId).success) {
    throw new AppError(errorCodes.validation, '缺少有效的联系人 ID', 400)
  }
  const userId = userIdOf(c)
  const style = await pool.query(
    `SELECT ${STYLE_COLS} FROM contact_styles WHERE user_id = $1 AND contact_id = $2`,
    [userId, contactId],
  )
  const row = style.rows[0] as Record<string, unknown> | undefined
  const legacy = await pool.query(
    `SELECT id, contact_name, profile, source, legacy_updated_at, imported_at
     FROM contact_legacy_styles
     WHERE user_id = $1 AND contact_id = $2
     ORDER BY imported_at DESC LIMIT 20`,
    [userId, contactId],
  )
  const legacyProfiles = legacy.rows.map((item) => ({
    id: item.id,
    contactName: item.contact_name,
    profile: decryptJson(item.profile) ?? {},
    source: item.source ?? {},
    legacyUpdatedAt: item.legacy_updated_at ?? null,
    importedAt: item.imported_at,
  }))
  if (!row) return c.json(ok({ item: null, versions: [], coveredCount: 0, legacyProfiles }))

  const [versions, covered] = await Promise.all([
    pool.query(
      `SELECT version, profile, source, provider, model, created_at
       FROM contact_style_versions WHERE user_id = $1 AND style_id = $2
       ORDER BY version DESC LIMIT 30`,
      [userId, row.id],
    ),
    pool.query('SELECT count(*)::int AS count FROM style_covered_messages WHERE style_id = $1', [
      row.id,
    ]),
  ])
  return c.json(
    ok({
      item: rowToStyle(row),
      versions: versions.rows.map((item) => ({
        version: Number(item.version),
        profile: decryptJson(item.profile) ?? {},
        source: item.source ?? {},
        provider: item.provider ?? null,
        model: item.model ?? null,
        createdAt: item.created_at,
      })),
      coveredCount: Number(covered.rows[0]?.count ?? 0),
      legacyProfiles,
    }),
  )
})

/** 已用于风格分析的消息：增量更新只处理未覆盖部分。 */
styleRoutes.get('/:contactId/coverage', async (c) => {
  const userId = userIdOf(c)
  const style = await pool.query(
    `SELECT id FROM contact_styles WHERE user_id = $1 AND contact_id = $2`,
    [userId, c.req.param('contactId')],
  )
  const row = style.rows[0] as { id: string } | undefined
  if (!row) return c.json(ok({ messageIds: [] }))
  const result = await pool.query(
    'SELECT message_id FROM style_covered_messages WHERE style_id = $1',
    [row.id],
  )
  return c.json(ok({ messageIds: result.rows.map((item) => item.message_id as string) }))
})

/**
 * 保存一次风格建档或增量更新的结果：
 * 档案、版本快照与本批覆盖消息在同一事务内写入；
 * 任何一步失败都不会留下“只更新了档案但没有覆盖”的不一致状态。
 */
styleRoutes.put('/:contactId', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.param('contactId')
  await assertContact(userId, contactId)
  const body = saveSchema.parse(await c.req.json())

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query(
      `SELECT id, version FROM contact_styles
       WHERE user_id = $1 AND contact_id = $2 FOR UPDATE`,
      [userId, contactId],
    )
    const current = existing.rows[0] as { id: string; version: number } | undefined
    const nextVersion = current ? Number(current.version) + 1 : 1

    let styleId: string
    if (current) {
      styleId = current.id
      await client.query(
        `UPDATE contact_styles SET
           contact_name = $3,
           profile = $4,
           source = $5,
           version = $6,
           provider = $7,
           model = $8,
           updated_at = now()
         WHERE id = $1 AND user_id = $2`,
        [
          current.id,
          userId,
          body.contactName,
          encryptJson(body.profile),
          JSON.stringify(body.source),
          nextVersion,
          body.provider ?? null,
          body.model ?? null,
        ],
      )
    } else {
      const inserted = await client.query(
        `INSERT INTO contact_styles
          (user_id, contact_id, contact_name, profile, source, version, provider, model)
         VALUES ($1,$2,$3,$4,$5,1,$6,$7)
         RETURNING id`,
        [
          userId,
          contactId,
          body.contactName,
          encryptJson(body.profile),
          JSON.stringify(body.source),
          body.provider ?? null,
          body.model ?? null,
        ],
      )
      styleId = inserted.rows[0].id as string
    }

    await client.query(
      `INSERT INTO contact_style_versions
        (user_id, style_id, version, profile, source, provider, model)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (style_id, version) DO NOTHING`,
      [
        userId,
        styleId,
        nextVersion,
        encryptJson(body.profile),
        JSON.stringify(body.source),
        body.provider ?? null,
        body.model ?? null,
      ],
    )

    let covered = 0
    if (body.coveredMessageIds.length > 0) {
      const inserted = await client.query(
        `INSERT INTO style_covered_messages (style_id, message_id)
         SELECT $1, m.id
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.user_id = $2 AND c.contact_id = $3 AND m.id = ANY($4::uuid[])
         ON CONFLICT (style_id, message_id) DO NOTHING
         RETURNING message_id`,
        [styleId, userId, contactId, body.coveredMessageIds],
      )
      covered = inserted.rows.length
    }

    await client.query('COMMIT')
    const saved = await pool.query(`SELECT ${STYLE_COLS} FROM contact_styles WHERE id = $1`, [
      styleId,
    ])
    return c.json(
      ok({ item: rowToStyle(saved.rows[0] as Record<string, unknown>), covered }),
      201,
    )
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
})
