import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

/**
 * 沟通顾问的咨询历史（服务端持久化）。
 * - 关联用户与联系人，刷新、重新登录或换浏览器后可以恢复；
 * - 只保存用户的问题、AI 建议与用户反馈，不保存完整聊天记录；
 * - 严格按 user_id 校验，不能读取或覆盖他人的咨询。
 */

const COLS = `id, contact_id, report_id, context_kind, report_title, contact_name,
  report_created_at, title, problem, other_message, intent, messages, feedback,
  created_at, updated_at`

function rowToConsultation(r: Record<string, unknown>) {
  return {
    id: r.id,
    contactId: r.contact_id ?? null,
    reportId: r.report_id ?? null,
    contextKind: r.context_kind ?? 'none',
    reportTitle: r.report_title ?? null,
    contactName: r.contact_name ?? null,
    reportCreatedAt: r.report_created_at ?? null,
    title: r.title,
    problem: r.problem,
    otherMessage: r.other_message ?? '',
    intent: r.intent ?? '',
    messages: Array.isArray(r.messages) ? r.messages : [],
    feedback: r.feedback ?? {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

const saveSchema = z.object({
  contactId: z.string().uuid().nullish(),
  reportId: z.string().uuid().nullish(),
  contextKind: z.enum(['report', 'archive', 'none']).default('none'),
  reportTitle: z.string().max(300).nullish(),
  contactName: z.string().max(200).nullish(),
  reportCreatedAt: z.coerce.date().nullish(),
  title: z.string().trim().min(1).max(300),
  problem: z.string().trim().min(1).max(4000),
  otherMessage: z.string().max(4000).default(''),
  intent: z.string().max(4000).default(''),
  messages: z.array(z.record(z.string(), z.unknown())).max(200).default([]),
  feedback: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.coerce.date().nullish(),
})

export const advisorRoutes = new Hono<AppEnv>()

advisorRoutes.use('*', requireAuth)

advisorRoutes.get('/', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.query('contactId')
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 300)
  const params: unknown[] = [userId]
  let where = 'user_id = $1'
  if (contactId && z.string().uuid().safeParse(contactId).success) {
    params.push(contactId)
    where += ` AND contact_id = $${params.length}`
  }
  params.push(limit)
  const result = await pool.query(
    `SELECT ${COLS} FROM advisor_consultations WHERE ${where}
     ORDER BY updated_at DESC LIMIT $${params.length}`,
    params,
  )
  return c.json(ok({ items: result.rows.map(rowToConsultation) }))
})

advisorRoutes.get('/:id', async (c) => {
  const result = await pool.query(
    `SELECT ${COLS} FROM advisor_consultations WHERE id = $1 AND user_id = $2`,
    [c.req.param('id'), userIdOf(c)],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '咨询记录不存在', 404)
  return c.json(ok({ item: rowToConsultation(row as Record<string, unknown>) }))
})

advisorRoutes.put('/:id', async (c) => {
  const userId = userIdOf(c)
  const id = c.req.param('id')
  if (!z.string().uuid().safeParse(id).success) {
    throw new AppError(errorCodes.validation, '咨询记录 ID 不正确', 400)
  }
  const body = saveSchema.parse(await c.req.json())

  if (body.contactId) {
    const contact = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
      body.contactId,
      userId,
    ])
    if (contact.rows.length === 0) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
  }
  if (body.reportId) {
    const report = await pool.query(
      'SELECT id FROM relationship_reports WHERE id = $1 AND user_id = $2',
      [body.reportId, userId],
    )
    if (report.rows.length === 0) throw new AppError(errorCodes.notFound, '关系报告不存在', 404)
  }

  const existing = await pool.query(
    'SELECT id FROM advisor_consultations WHERE id = $1 AND user_id = $2',
    [id, userId],
  )
  if (existing.rows.length === 0) {
    const owner = await pool.query('SELECT id FROM advisor_consultations WHERE id = $1', [id])
    if (owner.rows.length > 0) throw new AppError(errorCodes.notFound, '咨询记录不存在', 404)
  }

  const result = await pool.query(
    `INSERT INTO advisor_consultations
      (id, user_id, contact_id, report_id, context_kind, report_title, contact_name,
       report_created_at, title, problem, other_message, intent, messages, feedback,
       created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
       COALESCE($15::timestamptz, now()), now())
     ON CONFLICT (id) DO UPDATE SET
       contact_id = EXCLUDED.contact_id,
       report_id = EXCLUDED.report_id,
       context_kind = EXCLUDED.context_kind,
       report_title = EXCLUDED.report_title,
       contact_name = EXCLUDED.contact_name,
       report_created_at = EXCLUDED.report_created_at,
       title = EXCLUDED.title,
       problem = EXCLUDED.problem,
       other_message = EXCLUDED.other_message,
       intent = EXCLUDED.intent,
       messages = EXCLUDED.messages,
       feedback = EXCLUDED.feedback,
       updated_at = now()
     WHERE advisor_consultations.user_id = $2
     RETURNING ${COLS}`,
    [
      id,
      userId,
      body.contactId ?? null,
      body.reportId ?? null,
      body.contextKind,
      body.reportTitle ?? null,
      body.contactName ?? null,
      body.reportCreatedAt ?? null,
      body.title,
      body.problem,
      body.otherMessage,
      body.intent,
      JSON.stringify(body.messages),
      JSON.stringify(body.feedback),
      body.createdAt ?? null,
    ],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '咨询记录不存在', 404)
  return c.json(ok({ item: rowToConsultation(row as Record<string, unknown>) }))
})

advisorRoutes.delete('/:id', async (c) => {
  const result = await pool.query(
    'DELETE FROM advisor_consultations WHERE id = $1 AND user_id = $2 RETURNING id',
    [c.req.param('id'), userIdOf(c)],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '咨询记录不存在', 404)
  return c.json(ok({ success: true }))
})
