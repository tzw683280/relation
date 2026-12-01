import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'

/**
 * 关系分析会话：只保存阅读进度、上下文记忆与请求记录。
 * 联系人来源不复制聊天内容，恢复时按 conversation_id 重新读取，保证证据可回查。
 */

const messageSchema = z.object({
  id: z.string().max(200),
  externalId: z.string().max(200).nullish(),
  sender: z.string().max(200),
  senderIsSelf: z.boolean(),
  timestamp: z.number().nullish(),
  timeLabel: z.string().max(60),
  text: z.string().max(20_000),
})

const createSchema = z.object({
  source: z.enum(['contact', 'file']),
  contactId: z.string().uuid().nullish(),
  conversationId: z.string().uuid().nullish(),
  projectId: z.string().uuid().nullish(),
  batchIndex: z.number().int().min(0).nullish(),
  batchTotal: z.number().int().min(0).nullish(),
  fileName: z.string().max(300).nullish(),
  fileChecksum: z.string().max(200).nullish(),
  rangeFrom: z.number().int().min(0).nullish(),
  rangeTo: z.number().int().min(0).nullish(),
  rangeFirstAt: z.number().nullish(),
  rangeLastAt: z.number().nullish(),
  title: z.string().trim().min(1).max(300),
  fingerprint: z.string().trim().min(1).max(300),
  contactName: z.string().max(200).nullish(),
  conversationTitle: z.string().max(300).nullish(),
  isGroup: z.boolean().default(false),
  messages: z.array(messageSchema).max(30_000).nullish(),
  messageTotal: z.number().int().min(0).default(0),
  messageChars: z.number().int().min(0).default(0),
  provider: z.string().max(50).nullish(),
  model: z.string().max(200).nullish(),
})

const patchSchema = z.object({
  cursor: z.number().int().min(0).optional(),
  memory: z.array(z.unknown()).optional(),
  status: z
    .enum(['ready', 'reading', 'synthesizing', 'saving', 'paused', 'stopped', 'failed', 'completed'])
    .optional(),
  provider: z.string().max(50).nullish(),
  model: z.string().max(200).nullish(),
  requests: z.array(z.record(z.string(), z.unknown())).optional(),
  lastError: z.record(z.string(), z.unknown()).nullish(),
  reportId: z.string().uuid().nullish(),
  reportDraft: z.record(z.string(), z.unknown()).nullish(),
  messageTotal: z.number().int().min(0).optional(),
  messageChars: z.number().int().min(0).optional(),
  /** 真正发送给模型的消息 ID；服务端与已有记录做并集，避免并发覆盖。 */
  analyzedMessageIds: z.array(z.string().min(1).max(200)).max(30_000).optional(),
})

const SELECT_COLS = `id, source, contact_id, conversation_id, title, fingerprint, contact_name,
  conversation_title, is_group, messages, message_total, message_chars, cursor, memory, status,
  provider, model, requests, last_error, report_id, report_draft, project_id, batch_index,
  batch_total, file_name, file_checksum, range_from, range_to, range_first_at, range_last_at,
  created_at, updated_at`

function rowToSession(r: Record<string, unknown>, includeMessages: boolean) {
  return {
    id: r.id,
    source: r.source,
    contactId: r.contact_id,
    conversationId: r.conversation_id,
    projectId: r.project_id ?? null,
    batchIndex: r.batch_index ?? null,
    batchTotal: r.batch_total ?? null,
    fileName: r.file_name ?? null,
    fileChecksum: r.file_checksum ?? null,
    rangeFrom: r.range_from ?? null,
    rangeTo: r.range_to ?? null,
    rangeFirstAt: r.range_first_at === null || r.range_first_at === undefined ? null : Number(r.range_first_at),
    rangeLastAt: r.range_last_at === null || r.range_last_at === undefined ? null : Number(r.range_last_at),
    title: r.title,
    fingerprint: r.fingerprint,
    contactName: r.contact_name,
    conversationTitle: r.conversation_title,
    isGroup: r.is_group,
    ...(includeMessages ? { messages: r.messages, reportDraft: r.report_draft ?? null } : {}),
    messageTotal: r.message_total,
    messageChars: r.message_chars,
    cursor: r.cursor,
    memory: r.memory,
    status: r.status,
    provider: r.provider,
    model: r.model,
    requests: r.requests,
    lastError: r.last_error,
    reportId: r.report_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export const analysisRoutes = new Hono<AppEnv>()

analysisRoutes.use('*', requireAuth)

analysisRoutes.get('/', async (c) => {
  const limit = Math.min(Number(c.req.query('limit') ?? 30) || 30, 100)
  const contactId = c.req.query('contactId')
  const projectId = c.req.query('projectId')
  const fileChecksum = c.req.query('fileChecksum')
  const params: unknown[] = [userIdOf(c)]
  let where = 'user_id = $1'
  if (contactId) {
    params.push(contactId)
    where += ` AND contact_id = $${params.length}`
  }
  if (projectId) {
    params.push(projectId)
    where += ` AND project_id = $${params.length}`
  }
  if (fileChecksum) {
    params.push(fileChecksum)
    where += ` AND file_checksum = $${params.length}`
  }
  params.push(limit)
  const result = await pool.query(
    `SELECT ${SELECT_COLS} FROM analysis_sessions WHERE ${where}
     ORDER BY updated_at DESC LIMIT $${params.length}`,
    params,
  )
  return c.json(
    ok({ items: result.rows.map((row) => rowToSession(row as Record<string, unknown>, false)) }),
  )
})

/** 创建或返回同一指纹的既有会话：重复点击不会产生第二个任务，也不会重复计费。 */
analysisRoutes.post('/', async (c) => {
  const body = createSchema.parse(await c.req.json())
  const userId = userIdOf(c)
  const existing = await pool.query(
    `SELECT ${SELECT_COLS} FROM analysis_sessions WHERE user_id = $1 AND fingerprint = $2`,
    [userId, body.fingerprint],
  )
  const existingRow = existing.rows[0]
  if (existingRow) {
    return c.json(ok({ item: rowToSession(existingRow as Record<string, unknown>, true), created: false }))
  }

  const result = await pool.query(
    `INSERT INTO analysis_sessions
      (user_id, source, contact_id, conversation_id, title, fingerprint, contact_name,
       conversation_title, is_group, messages, message_total, message_chars, provider, model,
       project_id, batch_index, batch_total, file_name, file_checksum, range_from, range_to,
       range_first_at, range_last_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
     ON CONFLICT (user_id, fingerprint) DO NOTHING
     RETURNING ${SELECT_COLS}`,
    [
      userId,
      body.source,
      body.contactId ?? null,
      body.conversationId ?? null,
      body.title,
      body.fingerprint,
      body.contactName ?? null,
      body.conversationTitle ?? null,
      body.isGroup,
      body.messages ? JSON.stringify(body.messages) : null,
      body.messageTotal,
      body.messageChars,
      body.provider ?? null,
      body.model ?? null,
      body.projectId ?? null,
      body.batchIndex ?? null,
      body.batchTotal ?? null,
      body.fileName ?? null,
      body.fileChecksum ?? null,
      body.rangeFrom ?? null,
      body.rangeTo ?? null,
      body.rangeFirstAt ?? null,
      body.rangeLastAt ?? null,
    ],
  )
  const row = result.rows[0]
  if (!row) {
    // 并发创建：回读已存在的那条。
    const again = await pool.query(
      `SELECT ${SELECT_COLS} FROM analysis_sessions WHERE user_id = $1 AND fingerprint = $2`,
      [userId, body.fingerprint],
    )
    return c.json(ok({ item: rowToSession(again.rows[0] as Record<string, unknown>, true), created: false }))
  }
  return c.json(ok({ item: rowToSession(row as Record<string, unknown>, true), created: true }), 201)
})

analysisRoutes.get('/:id', async (c) => {
  const result = await pool.query(
    `SELECT ${SELECT_COLS} FROM analysis_sessions WHERE id = $1 AND user_id = $2`,
    [c.req.param('id'), userIdOf(c)],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '分析任务不存在', 404)
  return c.json(ok({ item: rowToSession(row as Record<string, unknown>, true) }))
})

analysisRoutes.patch('/:id', async (c) => {
  const body = patchSchema.parse(await c.req.json())
  const sets: string[] = []
  const params: unknown[] = [c.req.param('id'), userIdOf(c)]
  const push = (column: string, value: unknown) => {
    params.push(value)
    sets.push(`${column} = $${params.length}`)
  }
  if (body.cursor !== undefined) push('cursor', body.cursor)
  if (body.memory !== undefined) push('memory', JSON.stringify(body.memory))
  if (body.status !== undefined) push('status', body.status)
  if (body.provider !== undefined) push('provider', body.provider)
  if (body.model !== undefined) push('model', body.model)
  if (body.requests !== undefined) push('requests', JSON.stringify(body.requests))
  if (body.lastError !== undefined) push('last_error', body.lastError === null ? null : JSON.stringify(body.lastError))
  if (body.reportId !== undefined) push('report_id', body.reportId)
  if (body.reportDraft !== undefined)
    push('report_draft', body.reportDraft === null ? null : JSON.stringify(body.reportDraft))
  if (body.messageTotal !== undefined) push('message_total', body.messageTotal)
  if (body.messageChars !== undefined) push('message_chars', body.messageChars)
  if (body.analyzedMessageIds !== undefined) {
    params.push(JSON.stringify(body.analyzedMessageIds))
    sets.push(`analyzed_message_ids = (
      SELECT COALESCE(jsonb_agg(DISTINCT value), '[]'::jsonb)
      FROM jsonb_array_elements_text(
        COALESCE(analyzed_message_ids, '[]'::jsonb) || $${params.length}::jsonb
      ) AS t(value)
    )`)
  }
  if (sets.length === 0) return c.json(ok({ success: true }))

  const result = await pool.query(
    `UPDATE analysis_sessions SET ${sets.join(', ')}, updated_at = now()
     WHERE id = $1 AND user_id = $2
     RETURNING ${SELECT_COLS}`,
    params,
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '分析任务不存在', 404)
  return c.json(ok({ item: rowToSession(row as Record<string, unknown>, false) }))
})

analysisRoutes.delete('/:id', async (c) => {
  const result = await pool.query(
    'DELETE FROM analysis_sessions WHERE id = $1 AND user_id = $2 RETURNING id',
    [c.req.param('id'), userIdOf(c)],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '分析任务不存在', 404)
  return c.json(ok({ success: true }))
})
