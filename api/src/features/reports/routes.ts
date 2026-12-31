import { matchesConversation } from '../conversations/identity.js'
import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { requestIp } from '../../lib/audit.js'
import { deleteReport } from '../../lib/data-deletion.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { decryptJson, encryptJson } from '../../lib/data-crypto.js'
import { accountViewSql, platformOfQuery, platformSources } from '../../lib/platform.js'

const createSchema = z.object({
  analysisSessionId: z.uuid().optional(),
  operationId: z.uuid().optional(),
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
    content: decryptJson(r.content),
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
  const contactId = c.req.query('contactId')
  const platform = platformOfQuery(c.req.query('platform'))
  const params: unknown[] = [userIdOf(c)]
  let where = 'rr.user_id = $1'
  const view = c.req.query('view')
  const reportId = c.req.query('reportId')
  if (reportId !== undefined) {
    params.push(z.uuid().parse(reportId))
    where += ` AND rr.id = $${params.length}`
  }
  if (view !== undefined) {
    where += ' AND ' + accountViewSql(platform, view, params, true)
  } else if (platform) {
    params.push(platformSources(platform))
    where += ` AND (rr.contact_id IS NULL OR ct.source = ANY($${params.length}))`
  }
  if (projectId) {
    params.push(projectId)
    where += ` AND rr.project_id = $${params.length}`
  }
  if (contactId) {
    params.push(z.uuid().parse(contactId))
    where += ` AND rr.contact_id = $${params.length}`
  }
  params.push(limit, offset)
  const result = await pool.query(
    `SELECT count(*) OVER() AS report_total, rr.id, rr.contact_id, rr.conversation_id, rr.project_id, rr.title, rr.content,
            rr.model_provider, rr.model_name, rr.status, rr.report_kind,
            rr.source_report_ids, rr.created_at, rr.updated_at
     FROM relationship_reports rr
     LEFT JOIN contacts ct ON ct.id = rr.contact_id AND ct.user_id = rr.user_id
     WHERE ${where}
     ORDER BY rr.created_at DESC, rr.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  return c.json(ok({ items: result.rows.map(rowToReport), total: Number(result.rows[0]?.report_total ?? 0), scoped: view !== undefined }))
})

reportRoutes.post('/', async (c) => {
  const body = createSchema.parse(await c.req.json())
  const userId = userIdOf(c)
  if (body.contactId || body.conversationId) {
    const scope = body.content.scope as Record<string, unknown> | undefined
    const owner = await pool.query(
      `SELECT ct.source, ct.external_id AS owner_key, v.external_id, v.kind
       FROM contacts ct LEFT JOIN conversations v
         ON v.contact_id=ct.id AND v.user_id=ct.user_id AND v.id=$3
       WHERE ct.user_id=$1 AND ct.id=$2`,
      [userId, body.contactId ?? null, body.conversationId ?? null],
    )
    const row = owner.rows[0]
    if (!row || (scope?.contactId && scope.contactId !== body.contactId) ||
        (body.conversationId && ((scope?.conversationId && scope.conversationId !== body.conversationId) ||
          !matchesConversation(row.source, row.owner_key, row.external_id, row.kind) ||
          (typeof scope?.isGroup === 'boolean' && scope.isGroup !== (row.kind === 'group')))))
      throw new AppError(errorCodes.validation, '报告与联系人或会话归属不一致，请核对来源')
  }
  if (body.analysisSessionId) {
    const session = await pool.query<{ report_id: string | null }>(
      `SELECT report_id FROM analysis_sessions
       WHERE id = $1 AND user_id = $2
         AND contact_id IS NOT DISTINCT FROM $3::uuid
         AND conversation_id IS NOT DISTINCT FROM $4::uuid
         AND project_id IS NOT DISTINCT FROM $5::uuid`,
      [body.analysisSessionId, userId, body.contactId ?? null, body.conversationId ?? null, body.projectId ?? null],
    )
    if (!session.rows[0] || body.reportKind !== 'single') {
      throw new AppError(errorCodes.notFound, '未找到匹配的分析任务', 404)
    }
    if (session.rows[0].report_id) {
      const existing = await pool.query(
        `SELECT ${REPORT_COLS} FROM relationship_reports WHERE id = $1 AND user_id = $2`,
        [session.rows[0].report_id, userId],
      )
      if (existing.rows[0]) return c.json(ok({ item: rowToReport(existing.rows[0]) }))
    }
  }
  // A single integration operation keeps its ID across local write retries.
  const reportId = body.analysisSessionId ?? (body.reportKind === 'integrated' ? body.operationId : null)
  // A saved report keeps the same ID when the client loses the POST response or retries the session update.
  const result = await pool.query(
    `INSERT INTO relationship_reports
      (id, user_id, contact_id, conversation_id, project_id, title, content, model_provider,
       model_name, status, report_kind, source_report_ids)
     VALUES (COALESCE($12::uuid, gen_random_uuid()),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (id) DO NOTHING
     RETURNING ${REPORT_COLS}`,
    [
      userId,
      body.contactId ?? null,
      body.conversationId ?? null,
      body.projectId ?? null,
      body.title,
      encryptJson(body.content),
      body.modelProvider ?? null,
      body.modelName ?? null,
      body.status,
      body.reportKind,
      body.sourceReportIds ? JSON.stringify(body.sourceReportIds) : null,
      reportId ?? null,
    ],
  )
  if (result.rows[0]) return c.json(ok({ item: rowToReport(result.rows[0]) }), 201)
  const existing = await pool.query(
    `SELECT ${REPORT_COLS} FROM relationship_reports
     WHERE id = $1 AND user_id = $2
       AND contact_id IS NOT DISTINCT FROM $3::uuid
       AND conversation_id IS NOT DISTINCT FROM $4::uuid
       AND project_id IS NOT DISTINCT FROM $5::uuid
       AND report_kind = $6`,
    [reportId, userId, body.contactId ?? null, body.conversationId ?? null,
      body.projectId ?? null, body.reportKind],
  )
  if (!existing.rows[0]) throw new AppError(errorCodes.notFound, '未找到匹配的分析报告', 404)
  return c.json(ok({ item: rowToReport(existing.rows[0]) }))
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
  const result = await deleteReport(userIdOf(c), c.req.param('id'), requestIp(c))
  return c.json(ok({ success: true, ...result }))
})
