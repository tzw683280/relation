import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

/**
 * 导入批次云端记录。
 * 聊天消息本身已写入 PostgreSQL；这里补齐导入任务的进度与结果，便于跨设备查看。
 * 前端仍保留本机任务作为离线进度缓存，云端的 updated_at 是权威同步时间。
 */

const rangeSchema = z
  .object({
    start: z.number().optional(),
    end: z.number().optional(),
  })
  .default({})

const upsertSchema = z.object({
  jobKey: z.string().min(1).max(500),
  sessionId: z.string().min(1).max(300),
  displayName: z.string().trim().min(1).max(200),
  kind: z.enum(['friend', 'group']).default('friend'),
  range: rangeSchema,
  total: z.number().int().min(0).default(0),
  offset: z.number().int().min(0).default(0),
  read: z.number().int().min(0).default(0),
  saved: z.number().int().min(0).default(0),
  duplicates: z.number().int().min(0).default(0),
  failed: z.number().int().min(0).default(0),
  batches: z.number().int().min(0).default(0),
  contactId: z.string().uuid().nullish(),
  conversationId: z.string().uuid().nullish(),
  cloudTotal: z.number().int().min(0).nullish(),
  status: z
    .enum(['running', 'pausing', 'paused', 'stopping', 'stopped', 'failed', 'completed', 'incomplete'])
    .default('running'),
  lastError: z.string().max(2000).nullish(),
  startedAt: z.coerce.date().nullish(),
  finishedAt: z.coerce.date().nullish(),
})

const COLS = `id, job_key, session_id, display_name, kind, "range", total, offset_count,
  read_count, saved_count, duplicate_count, failed_count, batch_count, contact_id,
  conversation_id, cloud_total, status, last_error, started_at, finished_at, updated_at`

function rowToBatch(r: Record<string, unknown>) {
  return {
    id: r.id,
    jobKey: r.job_key,
    sessionId: r.session_id,
    displayName: r.display_name,
    kind: r.kind,
    range: r.range ?? {},
    total: Number(r.total ?? 0),
    offset: Number(r.offset_count ?? 0),
    read: Number(r.read_count ?? 0),
    saved: Number(r.saved_count ?? 0),
    duplicates: Number(r.duplicate_count ?? 0),
    failed: Number(r.failed_count ?? 0),
    batches: Number(r.batch_count ?? 0),
    contactId: r.contact_id ?? null,
    conversationId: r.conversation_id ?? null,
    cloudTotal: r.cloud_total === null || r.cloud_total === undefined ? null : Number(r.cloud_total),
    status: r.status,
    lastError: r.last_error ?? null,
    startedAt: r.started_at ?? null,
    finishedAt: r.finished_at ?? null,
    updatedAt: r.updated_at,
  }
}

export const importBatchRoutes = new Hono<AppEnv>()

importBatchRoutes.use('*', requireAuth)

importBatchRoutes.get('/', async (c) => {
  const userId = userIdOf(c)
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 300)
  const result = await pool.query(
    `SELECT ${COLS} FROM import_batches
     WHERE user_id = $1 ORDER BY updated_at DESC LIMIT $2`,
    [userId, limit],
  )
  return c.json(ok({ items: result.rows.map((row) => rowToBatch(row as Record<string, unknown>)) }))
})

importBatchRoutes.put('/', async (c) => {
  const userId = userIdOf(c)
  const body = upsertSchema.parse(await c.req.json())

  if (body.contactId) {
    const owned = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
      body.contactId,
      userId,
    ])
    if (owned.rows.length === 0) {
      throw new AppError(errorCodes.notFound, '导入批次关联的联系人不属于当前用户', 404)
    }
  }
  if (body.conversationId) {
    const owned = await pool.query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2', [
      body.conversationId,
      userId,
    ])
    if (owned.rows.length === 0) {
      throw new AppError(errorCodes.notFound, '导入批次关联的会话不属于当前用户', 404)
    }
  }

  const result = await pool.query(
    `INSERT INTO import_batches
       (user_id, job_key, session_id, display_name, kind, "range", total, offset_count,
        read_count, saved_count, duplicate_count, failed_count, batch_count, contact_id,
        conversation_id, cloud_total, status, last_error, started_at, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
     ON CONFLICT (user_id, job_key) DO UPDATE SET
       session_id = EXCLUDED.session_id,
       display_name = EXCLUDED.display_name,
       kind = EXCLUDED.kind,
       "range" = EXCLUDED."range",
       total = EXCLUDED.total,
       offset_count = EXCLUDED.offset_count,
       read_count = EXCLUDED.read_count,
       saved_count = EXCLUDED.saved_count,
       duplicate_count = EXCLUDED.duplicate_count,
       failed_count = EXCLUDED.failed_count,
       batch_count = EXCLUDED.batch_count,
       contact_id = COALESCE(EXCLUDED.contact_id, import_batches.contact_id),
       conversation_id = COALESCE(EXCLUDED.conversation_id, import_batches.conversation_id),
       cloud_total = EXCLUDED.cloud_total,
       status = EXCLUDED.status,
       last_error = EXCLUDED.last_error,
       started_at = COALESCE(import_batches.started_at, EXCLUDED.started_at),
       finished_at = EXCLUDED.finished_at,
       updated_at = now()
     RETURNING ${COLS}`,
    [
      userId,
      body.jobKey,
      body.sessionId,
      body.displayName,
      body.kind,
      JSON.stringify(body.range),
      body.total,
      body.offset,
      body.read,
      body.saved,
      body.duplicates,
      body.failed,
      body.batches,
      body.contactId ?? null,
      body.conversationId ?? null,
      body.cloudTotal ?? null,
      body.status,
      body.lastError ?? null,
      body.startedAt ?? null,
      body.finishedAt ?? null,
    ],
  )
  return c.json(ok({ item: rowToBatch(result.rows[0] as Record<string, unknown>) }))
})
