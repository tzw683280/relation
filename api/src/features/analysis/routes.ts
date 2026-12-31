import { calls } from './calls.js'
import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { decryptJson, encryptJson } from '../../lib/data-crypto.js'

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

const focusSchema = z
  .object({
    text: z.string().max(2000),
    presets: z.array(z.string().max(50)).max(20),
  })
  .nullish()

const contactInputSchema = z.object({
  profile: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  messageIds: z.array(z.uuid()).min(1).max(50_000),
  historicalAnalyzed: z.number().int().nonnegative(),
  mode: z.enum(['incremental', 'full']),
})

/**
 * 请求日志只允许消耗统计字段：即使客户端误传完整 prompt/响应，
 * 也在这里被剥离，避免 analysis_sessions.requests 变成聊天正文副本。
 */
const requestLogSchema = z.object({
  at: z.number().optional(),
  stage: z.enum(['read', 'report']).optional(),
  model: z.string().max(200).optional(),
  ok: z.boolean().optional(),
  kind: z.string().max(50).optional(),
  finishReason: z.string().max(100).nullish(),
  usageKnown: z.boolean().optional(),
  promptTokens: z.number().int().min(0).optional(),
  completionTokens: z.number().int().min(0).optional(),
  reasoningTokens: z.number().int().min(0).nullish(),
  cachedTokens: z.number().int().min(0).nullish(),
  thinkingLevel: z.string().max(30).nullish(),
})

/** 失败诊断只保留状态码、耗时、模型名与简短摘要，不保存供应商响应正文。 */
const diagnosticsSchema = z.object({
  status: z.number().int().optional(),
  model: z.string().max(200).optional(),
  durationMs: z.number().nonnegative().optional(),
  finishReason: z.string().max(100).nullish(),
  usage: z
    .object({
      promptTokens: z.number().int().min(0),
      completionTokens: z.number().int().min(0),
    })
    .nullish(),
  choices: z.number().int().min(0).optional(),
  contentChars: z.number().int().min(0).optional(),
  hasReasoning: z.boolean().optional(),
  reasoningTokens: z.number().int().min(0).nullish(),
  cachedTokens: z.number().int().min(0).nullish(),
  contentType: z.string().max(100).nullish(),
  temperature: z.number().nullish(),
  thinkingLevel: z.string().max(30).nullish(),
  thinkingParamsDropped: z.boolean().optional(),
  rootKeys: z.array(z.string().max(50)).max(20).optional(),
})

const lastErrorSchema = z.object({
  stage: z.string().max(40).optional(),
  kind: z.string().max(50).optional(),
  title: z.string().max(200).optional(),
  detail: z.string().max(500).optional(),
  snippet: z.string().max(500).optional(),
  diagnostics: diagnosticsSchema.nullish(),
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
  contactInput: contactInputSchema.optional(),
  messageTotal: z.number().int().min(0).default(0),
  messageChars: z.number().int().min(0).default(0),
  provider: z.string().max(50).nullish(),
  model: z.string().max(200).nullish(),
  /** 本次重点分析（选填）：自由文本 + 预设方向。 */
  focus: focusSchema,
})

const patchSchema = z.object({
  cursor: z.number().int().min(0).optional(),
  memory: z.array(z.unknown()).optional(),
  status: z
    .enum(['ready', 'reading', 'synthesizing', 'saving', 'paused', 'stopped', 'failed', 'completed'])
    .optional(),
  provider: z.string().max(50).nullish(),
  model: z.string().max(200).nullish(),
  requests: z.array(requestLogSchema).optional(),
  lastError: lastErrorSchema.nullish(),
  reportId: z.string().uuid().nullish(),
  reportDraft: z.record(z.string(), z.unknown()).nullish(),
  messageTotal: z.number().int().min(0).optional(),
  messageChars: z.number().int().min(0).optional(),
  /** 真正发送给模型的消息 ID；服务端与已有记录做并集，避免并发覆盖。 */
  dependsOn: z.uuid().optional(),
  analyzedMessageIds: z.array(z.string().min(1).max(200)).max(50_000).optional(),
})

const SELECT_COLS = `id, analysis_profile, source, contact_id, conversation_id, title, fingerprint, contact_name,
  conversation_title, is_group, messages, message_total, message_chars, cursor, memory, status,
  provider, model, requests, last_error, report_id, report_draft, project_id, batch_index,
  batch_total, file_name, file_checksum, range_from, range_to, range_first_at, range_last_at,
  focus, created_at, updated_at`

function rowToSession(r: Record<string, unknown>, includeMessages: boolean) {
  const stored = includeMessages ? decryptJson(r.messages) : null
  return {
    id: r.id,
    source: r.source,
    analysisProfile: r.analysis_profile,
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
    ...(includeMessages
      ? { messages: Array.isArray(stored) ? stored : null,
          contactInput: r.source === 'contact' && stored && !Array.isArray(stored) ? stored : undefined,
          reportDraft: decryptJson(r.report_draft) }
      : {}),
    messageTotal: r.message_total,
    messageChars: r.message_chars,
    cursor: r.cursor,
    memory: decryptJson(r.memory) ?? [],
    status: r.status,
    provider: r.provider,
    model: r.model,
    requests: decryptJson(r.requests) ?? [],
    lastError: decryptJson(r.last_error),
    reportId: r.report_id,
    focus: decryptJson(r.focus),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export const analysisRoutes = new Hono<AppEnv>()

analysisRoutes.use('*', requireAuth)
analysisRoutes.route('/calls', calls)

const coverageQuery = z.object({
  profile: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  contactId: z.uuid(),
  conversationId: z.uuid().optional(),
  start: z.iso.datetime().optional(),
  end: z.iso.datetime().optional(),
  mode: z.enum(['incremental', 'full']).default('incremental'),
})

analysisRoutes.get('/history/:id', async (c) => {
  const user = userIdOf(c)
  const id = z.uuid().parse(c.req.param('id'))
  const { rows } = await pool.query(
    `SELECT prev.id,prev.memory,prev.messages,r.content,
      ARRAY(SELECT unnest(u.ids) FROM analysis_units u WHERE u.session_id=prev.id AND u.invalid) AS invalid
     FROM analysis_sessions cur
     JOIN analysis_sessions prev ON prev.user_id=cur.user_id AND prev.contact_id=cur.contact_id
       AND prev.conversation_id IS NOT DISTINCT FROM cur.conversation_id
       AND prev.analysis_profile=cur.analysis_profile AND prev.status='completed' AND prev.id<>cur.id
     JOIN relationship_reports r ON r.id=prev.report_id AND r.user_id=prev.user_id AND r.contact_id=prev.contact_id AND r.status='completed'
     WHERE cur.user_id=$1 AND cur.id=$2 AND cur.contact_id=$3
     ORDER BY prev.updated_at DESC`, [user,id,z.uuid().parse(c.req.query('contactId'))])
  const items = rows.map((row) => {
    const snapshot = decryptJson<{messageIds: string[]}>(row.messages)
    const memory = decryptJson<unknown[]>(row.memory)
    const report = decryptJson<Record<string,unknown>>(row.content)
    if (!snapshot?.messageIds || !memory || !report) throw new AppError(errorCodes.internal,'无法读取完整历史记忆。',500)
    return { ids:snapshot.messageIds, invalid:row.invalid, memory, report }
  })
  return c.json(ok({items}))
})

analysisRoutes.get('/coverage', async (c) => {
  const input = coverageQuery.parse(c.req.query())
  const userId = userIdOf(c)
  if (input.start && input.end && Date.parse(input.start) > Date.parse(input.end)) {
    throw new AppError(errorCodes.validation, '开始时间不能晚于结束时间', 400)
  }
  const { rows: owners } = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [input.contactId, userId])
  if (!owners.length) throw new AppError(errorCodes.notFound, '联系人不存在', 404)

  const { rows } = await pool.query<{
    id: string | null; conversation_id: string; sent_at: Date; sort_key: string | null
    session_id: string | null; finished_at: Date | null
    historical_count: number; revision: string
  }>(
    `WITH completed AS (
       SELECT s.id AS session_id, s.updated_at AS finished_at, ids.value AS message_id
       FROM analysis_sessions s
       CROSS JOIN LATERAL jsonb_array_elements_text(s.analyzed_message_ids) ids(value)
       WHERE s.user_id = $1 AND s.contact_id = $2 AND s.status = 'completed'
         AND ($6::text IS NULL OR s.analysis_profile=$6)
         AND s.conversation_id IS NOT DISTINCT FROM $3::uuid
         AND EXISTS (SELECT 1 FROM relationship_reports r WHERE r.id=s.report_id
           AND r.user_id=s.user_id AND r.contact_id=s.contact_id AND r.status='completed')
     ), invalid AS (
       SELECT unnest(u.ids) AS mid, s.updated_at AS invalid_at
       FROM analysis_units u JOIN analysis_sessions s ON s.id=u.session_id
       WHERE u.invalid AND s.user_id=$1 AND s.contact_id=$2 AND s.status='completed'
         AND ($6::text IS NULL OR s.analysis_profile=$6) AND s.conversation_id IS NOT DISTINCT FROM $3::uuid
     ), latest AS (
       SELECT DISTINCT ON (message_id) message_id, session_id, finished_at
       FROM completed
       WHERE NOT EXISTS (SELECT 1 FROM analysis_changes ch WHERE ch.user_id=$1 AND ch.message_id::text=completed.message_id AND ch.changed_at >= completed.finished_at)
       AND NOT EXISTS (SELECT 1 FROM invalid i WHERE i.mid::text=completed.message_id AND i.invalid_at >= completed.finished_at)
       ORDER BY message_id, finished_at DESC, session_id DESC
     ), scoped AS (
       SELECT m.id, m.conversation_id, m.sent_at, m.seq, l.session_id, l.finished_at
       FROM messages m
       JOIN conversations cv ON cv.id = m.conversation_id AND cv.user_id = m.user_id
       LEFT JOIN latest l ON l.message_id = m.id::text
       WHERE m.user_id = $1 AND cv.contact_id = $2 AND ($3::uuid IS NULL OR cv.id = $3)
     ), history AS (
       SELECT count(session_id)::int AS historical_count FROM scoped
     )
     SELECT m.*, m.seq::text AS sort_key, history.historical_count,
       GREATEST((SELECT max(changed_at) FROM analysis_changes ch JOIN scoped ms ON ms.id=ch.message_id WHERE ch.user_id=$1),
         (SELECT max(invalid_at) FROM invalid))::text AS revision FROM history
     LEFT JOIN scoped m ON ($4::timestamptz IS NULL OR m.sent_at >= $4)
                       AND ($5::timestamptz IS NULL OR m.sent_at <= $5)
     ORDER BY m.sent_at, m.seq ASC NULLS LAST, m.id`,
    [userId, input.contactId, input.conversationId ?? null, input.start ?? null, input.end ?? null, input.profile ?? null],
  )
  const conversations = new Map<string, {
    conversationId: string; sessionId: string | null
    lastAnalyzedMessageId: string | null; lastAnalyzedMessageTimestamp: Date | null
    lastAnalyzedSortKey: string | null; analyzedMessageCount: number; lastSuccessfulAnalysisAt: Date | null
    pending: number
  }>()
  const messageIds: string[] = []
  let analyzed = 0
  let total = 0
  for (const row of rows) {
    if (!row.id) continue
    total++
    const cursor = conversations.get(row.conversation_id) ?? {
      conversationId: row.conversation_id, sessionId: null, lastAnalyzedMessageId: null,
      lastAnalyzedMessageTimestamp: null, lastAnalyzedSortKey: null, analyzedMessageCount: 0,
      lastSuccessfulAnalysisAt: null, pending: 0,
    }
    if (row.session_id) {
      analyzed++
      cursor.analyzedMessageCount++
      cursor.lastAnalyzedMessageId = row.id
      cursor.lastAnalyzedMessageTimestamp = row.sent_at
      cursor.lastAnalyzedSortKey = row.sort_key
      cursor.sessionId = row.session_id
      if (row.finished_at && (!cursor.lastSuccessfulAnalysisAt || row.finished_at > cursor.lastSuccessfulAnalysisAt)) {
        cursor.lastSuccessfulAnalysisAt = row.finished_at
      }
    } else {
      cursor.pending++
    }
    if (input.mode === 'full' || !row.session_id) messageIds.push(row.id)
    conversations.set(row.conversation_id, cursor)
  }
  return c.json(ok({
    revision: rows[0]?.revision ?? '0',
    total, analyzed, historicalAnalyzed: rows[0]?.historical_count ?? 0,
    skipped: input.mode === 'full' ? 0 : analyzed,
    pending: messageIds.length, messageIds,
    cursors: [...conversations.values()].map((cursor) => ({
      ...cursor,
      analysisStatus: cursor.pending === 0 ? 'completed' : cursor.analyzedMessageCount ? 'partial' : 'pending',
    })),
  }))
})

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
  if (body.contactInput) {
    if (body.source !== 'contact' || !body.contactId || body.messages) {
      throw new AppError(errorCodes.validation, '分析快照必须属于一个联系人', 400)
    }
    const ids = body.contactInput.messageIds
    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM messages m
       JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
       WHERE m.user_id = $1 AND c.contact_id = $2 AND m.id = ANY($3::uuid[])
         AND ($4::uuid IS NULL OR c.id = $4)`,
      [userId, body.contactId, ids, body.conversationId ?? null],
    )
    if (rows[0]?.count !== ids.length || ids.length !== body.messageTotal) {
      throw new AppError(errorCodes.validation, '分析快照中的消息已变化或不属于当前会话', 409)
    }
  }

  const result = await pool.query(
    `INSERT INTO analysis_sessions
      (user_id, source, contact_id, conversation_id, title, fingerprint, contact_name,
       conversation_title, is_group, messages, message_total, message_chars, provider, model,
       project_id, batch_index, batch_total, file_name, file_checksum, range_from, range_to,
       range_first_at, range_last_at, focus, analysis_profile)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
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
      encryptJson(body.contactInput ?? body.messages),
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
      encryptJson(body.focus),
      body.contactInput?.profile ?? null,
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
  if (body.memory !== undefined) push('memory', encryptJson(body.memory))
  if (body.status !== undefined) push('status', body.status)
  if (body.provider !== undefined) push('provider', body.provider)
  if (body.model !== undefined) push('model', body.model)
  if (body.requests !== undefined) push('requests', encryptJson(body.requests))
  if (body.lastError !== undefined) push('last_error', encryptJson(body.lastError))
  if (body.reportId !== undefined) push('report_id', body.reportId)
  if (body.reportDraft !== undefined) push('report_draft', encryptJson(body.reportDraft))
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

  const unit = body.analyzedMessageIds
  const recordUnit = unit?.length && unit.every((id) => z.uuid().safeParse(id).success)
  if (recordUnit) params.push(body.dependsOn ?? null, unit)
  const result = await pool.query(
    `WITH updated AS (UPDATE analysis_sessions SET ${sets.join(', ')}, updated_at = now()
     WHERE id = $1 AND user_id = $2 ${body.status && body.status !== 'completed' ? "AND status <> 'completed'" : ''} RETURNING ${SELECT_COLS})
    ${recordUnit ? `, unit AS (
      INSERT INTO analysis_units(session_id,first_id,depends_on,ids)
      SELECT id, ($${params.length}::uuid[])[pos], $${params.length - 1}::uuid, ($${params.length}::uuid[])[pos:pos+step-1]
      FROM updated CROSS JOIN LATERAL (
        SELECT CASE WHEN status='completed' THEN 200 ELSE cardinality($${params.length}::uuid[]) END AS step
      ) size CROSS JOIN LATERAL generate_series(1,cardinality($${params.length}::uuid[]),step) g(pos)
      WHERE source='contact' AND (status <> 'completed' OR NOT EXISTS (SELECT 1 FROM analysis_units WHERE session_id=$1))
      ON CONFLICT DO NOTHING
    )` : ''}
    SELECT * FROM updated`,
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
