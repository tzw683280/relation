import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { decryptJson, decryptText, encryptJson, encryptText } from '../../lib/data-crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { advisorWorkspaceRoutes } from './workspace.js'

/**
 * 沟通顾问的咨询历史（服务端持久化）。
 * - 关联用户与联系人，刷新、重新登录或换浏览器后可以恢复；
 * - 只保存用户的问题、AI 建议与用户反馈，不保存完整聊天记录；
 * - 按 user_id 和 contact_id 双重校验，旧接口不得读取或修改新工作区。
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
    title: decryptText(r.title as string | null) ?? '',
    problem: decryptText(r.problem as string | null) ?? '',
    otherMessage: decryptText(r.other_message as string | null) ?? '',
    intent: decryptText(r.intent as string | null) ?? '',
    messages: decryptJson<unknown[]>(r.messages) ?? [],
    feedback: r.feedback ?? {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

const saveSchema = z.object({
  contactId: z.uuid(),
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
advisorRoutes.route('/workspace', advisorWorkspaceRoutes)

advisorRoutes.get('/', async (c) => {
  const userId = userIdOf(c)
  const contactId = z.uuid().parse(c.req.query('contactId'))
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 300)
  const result = await pool.query(
    `SELECT ${COLS} FROM advisor_consultations WHERE user_id=$1 AND contact_id=$2 AND context_kind <> 'workspace'
     ORDER BY updated_at DESC LIMIT $3`,
    [userId, contactId, limit],
  )
  return c.json(ok({ items: result.rows.map(rowToConsultation) }))
})

advisorRoutes.get('/:id', async (c) => {
  const result = await pool.query(
    `SELECT ${COLS} FROM advisor_consultations WHERE id = $1 AND user_id = $2 AND contact_id=$3 AND context_kind <> 'workspace'`,
    [c.req.param('id'), userIdOf(c), z.uuid().parse(c.req.query('contactId'))],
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

  const contact = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
    body.contactId,
    userId,
  ])
  if (contact.rows.length === 0) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
  if (body.reportId) {
    const report = await pool.query(
      'SELECT id FROM relationship_reports WHERE id = $1 AND user_id = $2 AND contact_id = $3',
      [body.reportId, userId, body.contactId],
    )
    if (report.rows.length === 0) throw new AppError(errorCodes.notFound, '关系报告不存在', 404)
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
     WHERE advisor_consultations.user_id = $2 AND advisor_consultations.contact_id = $3 AND advisor_consultations.context_kind <> 'workspace'
     RETURNING ${COLS}`,
    [
      id,
      userId,
      body.contactId,
      body.reportId ?? null,
      body.contextKind,
      body.reportTitle ?? null,
      body.contactName ?? null,
      body.reportCreatedAt ?? null,
      encryptText(body.title),
      encryptText(body.problem),
      encryptText(body.otherMessage),
      encryptText(body.intent),
      encryptJson(body.messages),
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
    "DELETE FROM advisor_consultations WHERE id = $1 AND user_id = $2 AND contact_id=$3 AND context_kind <> 'workspace' RETURNING id",
    [c.req.param('id'), userIdOf(c), z.uuid().parse(c.req.query('contactId'))],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '咨询记录不存在', 404)
  return c.json(ok({ success: true }))
})
