import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

/**
 * 用户现实沟通反馈。
 * 这些内容是用户主动提供的主观信息，与聊天记录中的客观事实、AI 推测严格分开保存；
 * 反馈不会伪装成原始聊天事实，也不代表对方的真实想法。
 */

const COLS = `id, contact_id, consultation_id, stage_id, kind, adopted, sent_text, reaction,
  expected_met, effective_points, ai_misjudgements, later_understanding, created_at`

function rowToFeedback(r: Record<string, unknown>) {
  return {
    id: r.id,
    source: 'user' as const,
    contactId: r.contact_id,
    consultationId: r.consultation_id ?? null,
    stageId: r.stage_id ?? null,
    kind: r.kind ?? 'note',
    adopted: typeof r.adopted === 'boolean' ? r.adopted : null,
    sentText: r.sent_text ?? '',
    reaction: r.reaction ?? '',
    expectedMet: r.expected_met ?? null,
    effectivePoints: r.effective_points ?? '',
    aiMisjudgements: r.ai_misjudgements ?? '',
    laterUnderstanding: r.later_understanding ?? '',
    createdAt: r.created_at,
  }
}

const createSchema = z.object({
  contactId: z.string().uuid(),
  consultationId: z.string().uuid().nullish(),
  stageId: z.string().uuid().nullish(),
  kind: z.enum(['advisor_outcome', 'correction', 'note']).default('note'),
  adopted: z.boolean().nullish(),
  sentText: z.string().max(4000).default(''),
  reaction: z.string().max(4000).default(''),
  expectedMet: z.enum(['achieved', 'partial', 'not_achieved', 'unknown']).nullish(),
  effectivePoints: z.string().max(2000).default(''),
  aiMisjudgements: z.string().max(2000).default(''),
  laterUnderstanding: z.string().max(2000).default(''),
})

export const feedbackRoutes = new Hono<AppEnv>()

feedbackRoutes.use('*', requireAuth)

feedbackRoutes.get('/', async (c) => {
  const contactId = c.req.query('contactId')
  if (!contactId || !z.string().uuid().safeParse(contactId).success) {
    throw new AppError(errorCodes.validation, '缺少有效的联系人 ID', 400)
  }
  const result = await pool.query(
    `SELECT ${COLS} FROM contact_feedback
     WHERE user_id = $1 AND contact_id = $2
     ORDER BY created_at DESC LIMIT 100`,
    [userIdOf(c), contactId],
  )
  return c.json(ok({ items: result.rows.map(rowToFeedback) }))
})

feedbackRoutes.post('/', async (c) => {
  const userId = userIdOf(c)
  const body = createSchema.parse(await c.req.json())

  const contact = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
    body.contactId,
    userId,
  ])
  if (contact.rows.length === 0) throw new AppError(errorCodes.notFound, '联系人不存在', 404)

  if (body.consultationId) {
    const consultation = await pool.query(
      'SELECT id FROM advisor_consultations WHERE id = $1 AND user_id = $2 AND contact_id = $3',
      [body.consultationId, userId, body.contactId],
    )
    if (consultation.rows.length === 0) throw new AppError(errorCodes.notFound, '咨询记录不存在', 404)
  }
  if (body.stageId) {
    const stage = await pool.query(
      'SELECT id FROM archive_stages WHERE id = $1 AND user_id = $2 AND contact_id = $3',
      [body.stageId, userId, body.contactId],
    )
    if (stage.rows.length === 0) throw new AppError(errorCodes.notFound, '阶段记录不存在', 404)
  }

  const result = await pool.query(
    `INSERT INTO contact_feedback
      (user_id, contact_id, consultation_id, stage_id, kind, adopted, sent_text, reaction,
       expected_met, effective_points, ai_misjudgements, later_understanding)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING ${COLS}`,
    [
      userId,
      body.contactId,
      body.consultationId ?? null,
      body.stageId ?? null,
      body.kind,
      body.adopted ?? null,
      body.sentText,
      body.reaction,
      body.expectedMet ?? null,
      body.effectivePoints,
      body.aiMisjudgements,
      body.laterUnderstanding,
    ],
  )
  return c.json(ok({ item: rowToFeedback(result.rows[0] as Record<string, unknown>) }), 201)
})

feedbackRoutes.delete('/:id', async (c) => {
  const result = await pool.query(
    'DELETE FROM contact_feedback WHERE id = $1 AND user_id = $2 RETURNING id',
    [c.req.param('id'), userIdOf(c)],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '反馈不存在', 404)
  return c.json(ok({ success: true }))
})
