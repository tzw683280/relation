import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

/**
 * 分析项目：同一份文件的多批分析（或多个文件）归属于同一个项目。
 * 带文件校验值创建时会复用已有项目，保证重复上传不重复分析。
 */

const projectSchema = z.object({
  title: z.string().trim().min(1).max(300),
  contactId: z.string().uuid().nullish(),
  fileChecksum: z.string().max(200).nullish(),
})

const PROJECT_COLS = 'id, title, contact_id, file_checksum, created_at, updated_at'

function rowToProject(r: Record<string, unknown>) {
  return {
    id: r.id,
    title: r.title,
    contactId: r.contact_id,
    fileChecksum: r.file_checksum,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export const projectRoutes = new Hono<AppEnv>()

projectRoutes.use('*', requireAuth)

projectRoutes.get('/', async (c) => {
  const limit = Math.min(Number(c.req.query('limit') ?? 50) || 50, 100)
  const result = await pool.query(
    `SELECT ${PROJECT_COLS} FROM analysis_projects WHERE user_id = $1
     ORDER BY updated_at DESC LIMIT $2`,
    [userIdOf(c), limit],
  )
  return c.json(ok({ items: result.rows.map((row) => rowToProject(row as Record<string, unknown>)) }))
})

projectRoutes.post('/', async (c) => {
  const body = projectSchema.parse(await c.req.json())
  const userId = userIdOf(c)
  if (body.fileChecksum) {
    const existing = await pool.query(
      `SELECT ${PROJECT_COLS} FROM analysis_projects WHERE user_id = $1 AND file_checksum = $2`,
      [userId, body.fileChecksum],
    )
    if (existing.rows[0]) {
      return c.json(ok({ item: rowToProject(existing.rows[0] as Record<string, unknown>), created: false }))
    }
  }
  const inserted = await pool.query(
    `INSERT INTO analysis_projects (user_id, title, contact_id, file_checksum)
     VALUES ($1,$2,$3,$4) RETURNING ${PROJECT_COLS}`,
    [userId, body.title, body.contactId ?? null, body.fileChecksum ?? null],
  )
  return c.json(ok({ item: rowToProject(inserted.rows[0] as Record<string, unknown>), created: true }), 201)
})

projectRoutes.delete('/:id', async (c) => {
  const result = await pool.query(
    'DELETE FROM analysis_projects WHERE id = $1 AND user_id = $2 RETURNING id',
    [c.req.param('id'), userIdOf(c)],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '分析项目不存在', 404)
  return c.json(ok({ success: true }))
})
