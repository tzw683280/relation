import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

const createSchema = z.object({
  contactId: z.string().uuid().nullish(),
  conversationId: z.string().uuid().nullish(),
  projectId: z.string().uuid().nullish(),
  title: z.string().trim().min(1).max(300),
  content: z.record(z.string(), z.unknown()),
  modelProvider: z.string().max(100).nullish(),
  modelName: z.string().max(200).nullish(),
  status: z.string().max(50).default('completed'),
  reportKind: z.enum(['single', 'integrated']).default('single'),
  sourceReportIds: z.array(z.string().uuid()).max(200).nullish(),
})

const REPORT_COLS = `id, contact_id, conversation_id, project_id, title, content,
  model_provider, model_name, status, report_kind, source_report_ids, created_at, updated_at`

function rowToReport(r: Record<string, unknown>) {
  return {
    id: r.id,
    contactId: r.contact_id,
    conversationId: r.conversation_id,
    projectId: r.project_id ?? null,
    title: r.title,
    content: r.content,
    modelProvider: r.model_provider,
    modelName: r.model_name,
    status: r.status,
    reportKind: r.report_kind ?? 'single',
    sourceReportIds: r.source_report_ids ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export const reportRoutes = new Hono<AppEnv>()

reportRoutes.use('*', requireAuth)

reportRoutes.get('/', async (c) => {
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 500)
  const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0)
  const projectId = c.req.query('projectId')
  const params: unknown[] = [userIdOf(c)]
  let where = 'user_id = $1'
  if (projectId) {
    params.push(projectId)
    where += ` AND project_id = $${params.length}`
  }
  params.push(limit, offset)
  const result = await pool.query(
    `SELECT ${REPORT_COLS} FROM relationship_reports WHERE ${where}
     ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  return c.json(ok({ items: result.rows.map(rowToReport) }))
})

reportRoutes.post('/', async (c) => {
  const body = createSchema.parse(await c.req.json())
  const result = await pool.query(
    `INSERT INTO relationship_reports
      (user_id, contact_id, conversation_id, project_id, title, content, model_provider,
       model_name, status, report_kind, source_report_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING ${REPORT_COLS}`,
    [
      userIdOf(c),
      body.contactId ?? null,
      body.conversationId ?? null,
      body.projectId ?? null,
      body.title,
      JSON.stringify(body.content),
      body.modelProvider ?? null,
      body.modelName ?? null,
      body.status,
      body.reportKind,
      body.sourceReportIds ? JSON.stringify(body.sourceReportIds) : null,
    ],
  )
  return c.json(ok({ item: rowToReport(result.rows[0] as Record<string, unknown>) }), 201)
})

reportRoutes.get('/:id', async (c) => {
  const result = await pool.query(
    `SELECT ${REPORT_COLS} FROM relationship_reports WHERE id = $1 AND user_id = $2`,
    [c.req.param('id'), userIdOf(c)],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '报告不存在', 404)
  return c.json(ok({ item: rowToReport(row as Record<string, unknown>) }))
})

reportRoutes.delete('/:id', async (c) => {
  const result = await pool.query(
    'DELETE FROM relationship_reports WHERE id = $1 AND user_id = $2 RETURNING id',
    [c.req.param('id'), userIdOf(c)],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '报告不存在', 404)
  return c.json(ok({ success: true }))
})
