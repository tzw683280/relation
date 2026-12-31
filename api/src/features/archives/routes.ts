import { createHash } from 'node:crypto'

import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { decryptJson, encryptJson } from '../../lib/data-crypto.js'
import { ok } from '../../lib/http.js'
import {
  deriveBaselineDimensions,
  extractReportEvidenceIds,
} from './baseline-dimensions.js'

/**
 * 联系人长期关系档案。
 * 基线、阶段、已覆盖消息都保存在云端，刷新或换设备后可以恢复；
 * 不同联系人的档案与阶段严格隔离。
 */

const ARCHIVE_COLS = `id, contact_id, contact_name, baseline, baseline_report_id, baseline_at,
  baseline_dimensions, current_state, created_at, updated_at`

const STAGE_COLS = `id, archive_id, contact_id, stage_index, kind, range_start, range_end,
  message_count, duplicate_count, change_level, change_summary, report_id, provider, model,
  status, batch_key, message_ids, report_content, last_error, report_link_source, created_at`

const baselineSchema = z.object({
  contactName: z.string().trim().min(1).max(200),
  baseline: z.record(z.string(), z.unknown()),
  baselineReportId: z.string().uuid().nullish(),
  baselineAt: z.string().datetime().nullish(),
})

const stageSchema = z.object({
  kind: z.enum(['baseline', 'incremental', 'integrated']).default('incremental'),
  rangeStart: z.string().datetime().nullish(),
  rangeEnd: z.string().datetime().nullish(),
  messageIds: z.array(z.string().uuid()).max(30_000).default([]),
  changeLevel: z.enum(['none', 'minor', 'partial', 'significant']).default('none'),
  changeSummary: z.record(z.string(), z.unknown()).nullish(),
  currentState: z.record(z.string(), z.unknown()).nullish(),
  reportId: z.string().uuid().nullish(),
  reportContent: z.record(z.string(), z.unknown()).nullish(),
  provider: z.string().max(100).nullish(),
  model: z.string().max(200).nullish(),
  status: z.enum(['pending', 'completed', 'failed']).default('completed'),
  lastError: z.string().max(2000).nullish(),
})

function rowToArchive(r: Record<string, unknown>) {
  return {
    id: r.id,
    contactId: r.contact_id,
    contactName: r.contact_name,
    baseline: r.baseline ?? null,
    baselineReportId: r.baseline_report_id ?? null,
    baselineAt: r.baseline_at ?? null,
    baselineDimensions: r.baseline_dimensions ?? null,
    currentState: r.current_state ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function rowToStage(r: Record<string, unknown>) {
  return {
    id: r.id,
    archiveId: r.archive_id,
    contactId: r.contact_id,
    stageIndex: Number(r.stage_index),
    kind: r.kind,
    rangeStart: r.range_start ?? null,
    rangeEnd: r.range_end ?? null,
    messageCount: Number(r.message_count ?? 0),
    duplicateCount: Number(r.duplicate_count ?? 0),
    changeLevel: r.change_level ?? 'none',
    changeSummary: r.change_summary ?? null,
    reportId: r.report_id ?? null,
    provider: r.provider ?? null,
    model: r.model ?? null,
    status: r.status ?? 'completed',
    batchKey: r.batch_key ?? null,
    messageIds: Array.isArray(r.message_ids) ? (r.message_ids as string[]) : [],
    reportContent: decryptJson(r.report_content),
    lastError: r.last_error ?? null,
    reportLinkSource: r.report_link_source ?? null,
    createdAt: r.created_at,
  }
}

async function findArchive(userId: string, contactId: string) {
  const result = await pool.query(
    `SELECT ${ARCHIVE_COLS} FROM relationship_archives WHERE user_id = $1 AND contact_id = $2`,
    [userId, contactId],
  )
  return (result.rows[0] as Record<string, unknown> | undefined) ?? null
}

async function assertContact(userId: string, contactId: string) {
  const contact = await pool.query('SELECT id FROM contacts WHERE id = $1 AND user_id = $2', [
    contactId,
    userId,
  ])
  if (contact.rows.length === 0) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
}

function uuidIds(values: unknown[]): string[] {
  const ids = new Set<string>()
  for (const value of values) {
    if (typeof value === 'string' && z.string().uuid().safeParse(value).success) ids.add(value)
  }
  return [...ids]
}

/** 证据消息必须真实存在且属于当前用户与联系人，避免展示伪造证据。 */
async function validEvidenceIdSet(
  userId: string,
  contactId: string,
  candidateIds: string[],
): Promise<Set<string>> {
  if (candidateIds.length === 0) return new Set()
  const result = await pool.query<{ id: string }>(
    `SELECT m.id FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.user_id = $1 AND c.contact_id = $2 AND m.id = ANY($3::uuid[])`,
    [userId, contactId, candidateIds],
  )
  return new Set(result.rows.map((row) => row.id))
}

async function readBaselineReportContent(
  userId: string,
  contactId: string,
  reportId: string,
): Promise<unknown | null> {
  const result = await pool.query<{ content: unknown; contact_id: string | null }>(
    'SELECT content, contact_id FROM relationship_reports WHERE id = $1 AND user_id = $2',
    [reportId, userId],
  )
  const row = result.rows[0]
  if (!row) return null
  // 报告可以没有联系人（历史报告），但不能属于另一个联系人。
  if (row.contact_id && row.contact_id !== contactId) return null
  return decryptJson(row.content)
}

/** 从已保存报告推导逐维度证据；不调用模型，只过滤真实存在的消息。 */
async function deriveBaselineForReport(
  userId: string,
  contactId: string,
  reportId: string,
  fallbackEvidenceIds: string[],
): Promise<ReturnType<typeof deriveBaselineDimensions> | null> {
  const content = await readBaselineReportContent(userId, contactId, reportId)
  if (content === null) return null
  const candidates = uuidIds([...extractReportEvidenceIds(content), ...fallbackEvidenceIds])
  const valid = await validEvidenceIdSet(userId, contactId, candidates)
  return deriveBaselineDimensions(content, {
    sourceReportId: reportId,
    validMessageIds: valid,
    fallbackOverallEvidenceIds: uuidIds(fallbackEvidenceIds),
  })
}

export const archiveRoutes = new Hono<AppEnv>()

archiveRoutes.use('*', requireAuth)

/** 读取某个联系人的长期档案与全部阶段。 */
archiveRoutes.get('/', async (c) => {
  const contactId = c.req.query('contactId')
  if (!contactId || !z.string().uuid().safeParse(contactId).success) {
    throw new AppError(errorCodes.validation, '缺少有效的联系人 ID', 400)
  }
  const userId = userIdOf(c)
  const archive = await findArchive(userId, contactId)
  if (!archive) return c.json(ok({ item: null, stages: [], orphanReports: [] }))

  // 旧基线只有整份报告证据：第一次读取时按已保存报告保守补齐维度证据。
  // 失败不影响读取，也不会删除或覆盖旧基线。
  let current = archive
  if (!archive.baseline_dimensions && typeof archive.baseline_report_id === 'string') {
    const baselineRecord =
      archive.baseline && typeof archive.baseline === 'object'
        ? (archive.baseline as Record<string, unknown>)
        : null
    const fallback = Array.isArray(baselineRecord?.evidenceIds)
      ? baselineRecord.evidenceIds.filter((item): item is string => typeof item === 'string')
      : []
    try {
      const derived = await deriveBaselineForReport(
        userId,
        contactId,
        archive.baseline_report_id,
        fallback,
      )
      if (derived) {
        await pool.query(
          `UPDATE relationship_archives SET baseline_dimensions = $3
           WHERE id = $1 AND user_id = $2 AND baseline_dimensions IS NULL`,
          [archive.id, userId, JSON.stringify(derived)],
        )
        current = { ...archive, baseline_dimensions: derived }
      }
    } catch {
      // 保留旧基线原样；下次读取仍可重试。
    }
  }

  const [stages, orphans] = await Promise.all([
    pool.query(
      `SELECT ${STAGE_COLS} FROM archive_stages
       WHERE user_id = $1 AND archive_id = $2 ORDER BY stage_index ASC`,
      [userId, archive.id],
    ),
    pool.query(
      `SELECT r.id, r.title, r.content, r.report_kind, r.created_at
       FROM relationship_reports r
       WHERE r.user_id = $1 AND r.contact_id = $2
         AND COALESCE(r.report_kind, 'single') <> 'integrated'
         AND ($3::uuid IS NULL OR r.id <> $3::uuid)
         AND NOT EXISTS (
           SELECT 1 FROM archive_stages s
           WHERE s.user_id = $1 AND s.report_id = r.id
         )
       ORDER BY r.created_at DESC
       LIMIT 200`,
      [userId, contactId, archive.baseline_report_id ?? null],
    ),
  ])

  return c.json(
    ok({
      item: rowToArchive(current),
      stages: stages.rows.map((row) => rowToStage(row as Record<string, unknown>)),
      orphanReports: orphans.rows.map((row) => ({
        id: row.id,
        title: row.title,
        content: row.content,
        reportKind: row.report_kind ?? 'single',
        createdAt: row.created_at,
      })),
    }),
  )
})

/** 创建或更新基线。基线来自首次报告的结构化提取，不重复调用模型。 */
archiveRoutes.put('/:contactId', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.param('contactId')
  await assertContact(userId, contactId)
  const body = baselineSchema.parse(await c.req.json())
  let baselineDimensions: ReturnType<typeof deriveBaselineDimensions> | null = null
  if (body.baselineReportId) {
    // 报告必须属于当前用户且不与其他联系人冲突，避免把报告挂错档案。
    const content = await readBaselineReportContent(userId, contactId, body.baselineReportId)
    if (content === null) {
      throw new AppError(errorCodes.validation, '基线报告不存在或不属于该联系人', 400)
    }
    const fallback = Array.isArray(body.baseline.evidenceIds)
      ? body.baseline.evidenceIds.filter((item): item is string => typeof item === 'string')
      : []
    const candidates = uuidIds([...extractReportEvidenceIds(content), ...fallback])
    const valid = await validEvidenceIdSet(userId, contactId, candidates)
    baselineDimensions = deriveBaselineDimensions(content, {
      sourceReportId: body.baselineReportId,
      validMessageIds: valid,
      fallbackOverallEvidenceIds: uuidIds(fallback),
    })
  }
  const result = await pool.query(
    `INSERT INTO relationship_archives
      (user_id, contact_id, contact_name, baseline, baseline_report_id, baseline_at,
       baseline_dimensions)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (user_id, contact_id) DO UPDATE SET
       contact_name = EXCLUDED.contact_name,
       baseline = COALESCE(EXCLUDED.baseline, relationship_archives.baseline),
       baseline_report_id = COALESCE(EXCLUDED.baseline_report_id, relationship_archives.baseline_report_id),
       baseline_at = COALESCE(EXCLUDED.baseline_at, relationship_archives.baseline_at),
       baseline_dimensions = COALESCE(EXCLUDED.baseline_dimensions, relationship_archives.baseline_dimensions),
       updated_at = now()
     RETURNING ${ARCHIVE_COLS}`,
    [
      userId,
      contactId,
      body.contactName,
      JSON.stringify(body.baseline),
      body.baselineReportId ?? null,
      body.baselineAt ?? null,
      baselineDimensions ? JSON.stringify(baselineDimensions) : null,
    ],
  )
  return c.json(ok({ item: rowToArchive(result.rows[0] as Record<string, unknown>) }))
})

/**
 * 档案覆盖情况：
 * - messageIds：确认真正参与过分析的消息；
 * - uncertainIds：历史报告缺少精确消息清单、无法确认是否分析过的消息。
 * 前端只把 messageIds 视为已分析。
 */
archiveRoutes.get('/:contactId/coverage', async (c) => {
  const userId = userIdOf(c)
  const archive = await findArchive(userId, c.req.param('contactId'))
  if (!archive) return c.json(ok({ messageIds: [], uncertainIds: [] }))
  const result = await pool.query(
    `SELECT message_id, status FROM archive_covered_messages WHERE archive_id = $1`,
    [archive.id],
  )
  const analyzed: string[] = []
  const uncertain: string[] = []
  for (const row of result.rows) {
    if (row.status === 'analyzed') analyzed.push(row.message_id)
    else uncertain.push(row.message_id)
  }
  return c.json(ok({ messageIds: analyzed, uncertainIds: uncertain }))
})

/**
 * 历史覆盖回填：
 * 1. 只把分析会话中真实发送给模型的消息记为 analyzed；
 * 2. 旧报告没有精确消息清单时，把报告时间范围内的消息记为 uncertain，
 *    既不假装已分析，也不静默丢弃。
 */
archiveRoutes.post('/:contactId/coverage/backfill', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.param('contactId')
  const body = z
    .object({
      legacyRanges: z
        .array(
          z.object({
            firstAt: z.number().nullish(),
            lastAt: z.number().nullish(),
          }),
        )
        .max(50)
        .default([]),
    })
    .parse(await c.req.json())
  const archive = await findArchive(userId, contactId)
  if (!archive) throw new AppError(errorCodes.notFound, '请先建立关系档案', 404)

  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    // 只从已完成报告回填；阅读阶段的已保存分段仍属于原任务的恢复进度。
    const sessionIds = await client.query(
      `SELECT DISTINCT value AS id
       FROM analysis_sessions s, jsonb_array_elements_text(s.analyzed_message_ids) AS value
       WHERE s.user_id = $1 AND s.contact_id = $2 AND s.status = 'completed'`,
      [userId, contactId],
    )
    const confirmed = sessionIds.rows.map((row) => row.id as string)
    let analyzedCount = 0
    if (confirmed.length > 0) {
      const inserted = await client.query(
        `INSERT INTO archive_covered_messages (archive_id, message_id, status)
         SELECT $1, m.id, 'analyzed'
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.user_id = $2 AND c.contact_id = $3 AND m.id::text = ANY($4::text[])
         ON CONFLICT (archive_id, message_id) DO UPDATE SET status = 'analyzed'
         RETURNING message_id`,
        [archive.id, userId, contactId, confirmed],
      )
      analyzedCount = inserted.rows.length
    }

    let uncertainCount = 0
    for (const range of body.legacyRanges) {
      const start = range.firstAt == null ? null : new Date(range.firstAt).toISOString()
      const end = range.lastAt == null ? null : new Date(range.lastAt).toISOString()
      const inserted = await client.query(
        `INSERT INTO archive_covered_messages (archive_id, message_id, status)
         SELECT $1, m.id, 'uncertain'
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.user_id = $2 AND c.contact_id = $3
           AND ($4::timestamptz IS NULL OR m.sent_at >= $4)
           AND ($5::timestamptz IS NULL OR m.sent_at <= $5)
         ON CONFLICT (archive_id, message_id) DO NOTHING
         RETURNING message_id`,
        [archive.id, userId, contactId, start, end],
      )
      uncertainCount += inserted.rows.length
    }

    await client.query('COMMIT')
    return c.json(ok({ analyzed: analyzedCount, uncertain: uncertainCount }))
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
})

/**
 * 人工关联历史孤儿报告到某个阶段。
 * 只有在报告联系人、阶段归属与全部证据消息都能验证时才允许关联；
 * 任何一项无法确认就保留为「历史未关联报告」。
 */
archiveRoutes.post('/:contactId/orphan-reports/:reportId/link', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.param('contactId')
  const reportId = c.req.param('reportId')
  if (!z.string().uuid().safeParse(contactId).success || !z.string().uuid().safeParse(reportId).success) {
    throw new AppError(errorCodes.validation, '联系人 ID 或报告 ID 不正确', 400)
  }
  const body = z
    .object({ stageId: z.string().uuid() })
    .parse(await c.req.json())

  const report = await pool.query<{ content: unknown; contact_id: string | null }>(
    'SELECT content, contact_id FROM relationship_reports WHERE id = $1 AND user_id = $2',
    [reportId, userId],
  )
  const reportRow = report.rows[0]
  if (!reportRow || reportRow.contact_id !== contactId) {
    throw new AppError(errorCodes.notFound, '历史报告不存在或不属于该联系人', 404)
  }

  const stageResult = await pool.query(
    `SELECT ${STAGE_COLS} FROM archive_stages
     WHERE id = $1 AND user_id = $2 AND contact_id = $3`,
    [body.stageId, userId, contactId],
  )
  const stage = stageResult.rows[0] as Record<string, unknown> | undefined
  if (!stage) throw new AppError(errorCodes.notFound, '阶段记录不存在', 404)
  if (stage.status !== 'completed') {
    throw new AppError(errorCodes.conflict, '只能关联已完成的阶段', 409)
  }
  if (stage.report_id) {
    throw new AppError(errorCodes.conflict, '该阶段已经有关联报告', 409)
  }

  const evidenceIds = extractReportEvidenceIds(decryptJson(reportRow.content))
  if (evidenceIds.length === 0) {
    throw new AppError(errorCodes.conflict, '报告没有可验证的原始消息证据，不能关联', 409)
  }
  const stageMessageIds = new Set(
    Array.isArray(stage.message_ids)
      ? (stage.message_ids as unknown[]).filter((item): item is string => typeof item === 'string')
      : [],
  )
  const notInStage = evidenceIds.filter((id) => !stageMessageIds.has(id))
  if (notInStage.length > 0) {
    throw new AppError(errorCodes.conflict, '报告证据不属于该阶段分析的消息，不能关联', 409)
  }
  const valid = await validEvidenceIdSet(userId, contactId, evidenceIds)
  if (valid.size !== evidenceIds.length) {
    throw new AppError(errorCodes.conflict, '报告证据消息不存在或不属于该联系人，不能关联', 409)
  }

  const updated = await pool.query(
    `UPDATE archive_stages SET
       report_id = $4,
       report_link_source = 'manual_evidence_verified'
     WHERE id = $1 AND user_id = $2 AND contact_id = $3 AND report_id IS NULL
     RETURNING ${STAGE_COLS}`,
    [body.stageId, userId, contactId, reportId],
  )
  const row = updated.rows[0] as Record<string, unknown> | undefined
  if (!row) throw new AppError(errorCodes.conflict, '关联失败，阶段状态已经变化', 409)
  return c.json(ok({ item: rowToStage(row) }))
})

/** 按本批消息查询是否已经生成过阶段记录，避免重复分析、重复计费。 */
archiveRoutes.post('/:contactId/stages/lookup', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.param('contactId')
  const body = z
    .object({ messageIds: z.array(z.string().uuid()).min(1).max(30_000) })
    .parse(await c.req.json())
  const archive = await findArchive(userId, contactId)
  if (!archive) return c.json(ok({ item: null }))

  const owned = await pool.query(
    `SELECT m.id FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.user_id = $1 AND c.contact_id = $2 AND m.id = ANY($3::uuid[])`,
    [userId, contactId, body.messageIds],
  )
  const ids = owned.rows.map((row) => row.id as string).sort()
  if (ids.length === 0) return c.json(ok({ item: null }))
  const batchKey = createHash('sha256').update(ids.join(',')).digest('hex')
  const found = await pool.query(
    `SELECT ${STAGE_COLS} FROM archive_stages WHERE archive_id = $1 AND batch_key = $2`,
    [archive.id, batchKey],
  )
  const row = found.rows[0] as Record<string, unknown> | undefined
  return c.json(ok({ item: row ? rowToStage(row) : null }))
})

/**
 * 准备一个增量分析阶段：
 * 1. 同一批消息重复准备时返回已有阶段，绝不重复新建、也不会触发模型调用；
 * 2. 新阶段以 pending 状态落库，并保存本批消息 ID；
 * 3. 此时不写覆盖记录，只有 /complete 真正成功后才标记为已分析。
 */
archiveRoutes.post('/:contactId/stages/prepare', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.param('contactId')
  const body = z
    .object({
      messageIds: z.array(z.string().uuid()).min(1).max(30_000),
      kind: z.enum(['baseline', 'incremental', 'integrated']).default('incremental'),
      rangeStart: z.string().datetime().nullish(),
      rangeEnd: z.string().datetime().nullish(),
      provider: z.string().max(100).nullish(),
      model: z.string().max(200).nullish(),
    })
    .parse(await c.req.json())

  const archive = await findArchive(userId, contactId)
  if (!archive) throw new AppError(errorCodes.notFound, '请先生成该联系人的关系基线与档案', 404)

  const owned = await pool.query(
    `SELECT m.id FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.user_id = $1 AND c.contact_id = $2 AND m.id = ANY($3::uuid[])`,
    [userId, contactId, body.messageIds],
  )
  const validIds = owned.rows.map((row) => row.id as string).sort()
  if (validIds.length === 0) {
    throw new AppError(errorCodes.validation, '本批消息不属于当前联系人，无法分析', 400)
  }
  const batchKey = createHash('sha256').update(validIds.join(',')).digest('hex')

  const existing = await pool.query(
    `SELECT ${STAGE_COLS} FROM archive_stages WHERE archive_id = $1 AND batch_key = $2`,
    [archive.id, batchKey],
  )
  const row = existing.rows[0] as Record<string, unknown> | undefined
  if (row) {
    return c.json(ok({ item: rowToStage(row), created: false }))
  }

  try {
    const inserted = await pool.query(
      `INSERT INTO archive_stages
        (user_id, archive_id, contact_id, stage_index, kind, range_start, range_end,
         message_count, change_level, status, batch_key, message_ids, provider, model)
       VALUES ($1,$2,$3,
         (SELECT COALESCE(MAX(stage_index), 0) + 1 FROM archive_stages WHERE archive_id = $2),
         $4,$5,$6,$7,'none','pending',$8,$9,$10,$11)
       RETURNING ${STAGE_COLS}`,
      [
        userId,
        archive.id,
        contactId,
        body.kind,
        body.rangeStart ?? null,
        body.rangeEnd ?? null,
        validIds.length,
        batchKey,
        JSON.stringify(validIds),
        body.provider ?? null,
        body.model ?? null,
      ],
    )
    return c.json(ok({ item: rowToStage(inserted.rows[0] as Record<string, unknown>), created: true }), 201)
  } catch (error) {
    // 并发准备同一批消息：唯一索引冲突后直接复用已存在阶段。
    if ((error as { code?: string }).code === '23505') {
      const again = await pool.query(
        `SELECT ${STAGE_COLS} FROM archive_stages WHERE archive_id = $1 AND batch_key = $2`,
        [archive.id, batchKey],
      )
      const found = again.rows[0] as Record<string, unknown> | undefined
      if (found) return c.json(ok({ item: rowToStage(found), created: false }))
    }
    throw error
  }
})

/**
 * 完成一个阶段：报告、阶段状态、消息覆盖与档案当前状态在同一事务内提交。
 * - 已完成的阶段再次调用直接返回，不重复创建报告或覆盖记录；
 * - 报告写入失败时整个事务回滚，不会留下“有报告但没有阶段”的中间状态；
 * - 阶段保持 pending 时消息不会被标记为已分析，重试可复用已落库的模型结果。
 */
archiveRoutes.post('/:contactId/stages/:stageId/complete', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.param('contactId')
  const stageId = c.req.param('stageId')
  const body = z
    .object({
      reportTitle: z.string().trim().min(1).max(300).nullish(),
      reportContent: z.record(z.string(), z.unknown()).nullish(),
      currentState: z.record(z.string(), z.unknown()).nullish(),
    })
    .parse(await c.req.json())

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const locked = await client.query(
      `SELECT ${STAGE_COLS} FROM archive_stages
       WHERE id = $1 AND user_id = $2 AND contact_id = $3 FOR UPDATE`,
      [stageId, userId, contactId],
    )
    const stage = locked.rows[0] as Record<string, unknown> | undefined
    if (!stage) throw new AppError(errorCodes.notFound, '阶段记录不存在', 404)
    if (stage.status === 'completed') {
      await client.query('COMMIT')
      return c.json(
        ok({
          item: rowToStage(stage),
          duplicate: true,
          reportId: stage.report_id ?? null,
        }),
      )
    }

    const messageIds = Array.isArray(stage.message_ids) ? (stage.message_ids as string[]) : []
    let reportId = (stage.report_id as string | null) ?? null

    if (!reportId && body.reportContent) {
      const conversation = await client.query(
        `SELECT m.conversation_id AS id FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.user_id = $1 AND c.contact_id = $2 AND m.id = ANY($3::uuid[])
         LIMIT 1`,
        [userId, contactId, messageIds],
      )
      const conversationId = (conversation.rows[0]?.id as string | undefined) ?? null
      const inserted = await client.query(
        `INSERT INTO relationship_reports
          (user_id, contact_id, conversation_id, title, content, model_provider, model_name,
           status, report_kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'completed','single')
         RETURNING id`,
        [
          userId,
          contactId,
          conversationId,
          body.reportTitle ?? '阶段关系报告',
          encryptJson(body.reportContent),
          stage.provider ?? null,
          stage.model ?? null,
        ],
      )
      reportId = inserted.rows[0].id as string
    }

    const updated = await client.query(
      `UPDATE archive_stages SET
         report_id = $4,
         report_content = COALESCE($5, report_content),
         status = 'completed',
         last_error = NULL
       WHERE id = $1 AND user_id = $2 AND contact_id = $3
       RETURNING ${STAGE_COLS}`,
      [
        stageId,
        userId,
        contactId,
        reportId,
        encryptJson(body.reportContent),
      ],
    )

    if (messageIds.length > 0) {
      await client.query(
        `INSERT INTO archive_covered_messages (archive_id, message_id, stage_id, status)
         SELECT $1, m.id, $2, 'analyzed'
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.user_id = $3 AND c.contact_id = $4 AND m.id = ANY($5::uuid[])
         ON CONFLICT (archive_id, message_id) DO UPDATE SET
           stage_id = EXCLUDED.stage_id,
           status = 'analyzed',
           covered_at = now()`,
        [stage.archive_id, stageId, userId, contactId, messageIds],
      )
    }

    await client.query(
      `UPDATE relationship_archives SET
         current_state = COALESCE($3, current_state),
         updated_at = now()
       WHERE id = $1 AND user_id = $2`,
      [
        stage.archive_id,
        userId,
        body.currentState ? JSON.stringify(body.currentState) : null,
      ],
    )

    await client.query('COMMIT')
    return c.json(
      ok({
        item: rowToStage(updated.rows[0] as Record<string, unknown>),
        duplicate: false,
        reportId,
      }),
    )
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
})

/**
 * 追加一个阶段：写入阶段记录 + 覆盖消息（唯一约束去重）+ 更新当前状态。
 * 重复消息不会再次纳入分析，返回真实去重数量。
 */
archiveRoutes.post('/:contactId/stages', async (c) => {
  const userId = userIdOf(c)
  const contactId = c.req.param('contactId')
  const body = stageSchema.parse(await c.req.json())
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const locked = await client.query(
      `SELECT ${ARCHIVE_COLS} FROM relationship_archives
       WHERE user_id = $1 AND contact_id = $2 FOR UPDATE`,
      [userId, contactId],
    )
    const archive = locked.rows[0] as Record<string, unknown> | undefined
    if (!archive) throw new AppError(errorCodes.notFound, '请先生成该联系人的关系基线与档案', 404)

    // 只接受确实属于该联系人、该用户的消息，避免跨联系人串用证据。
    let validIds: string[] = []
    if (body.messageIds.length > 0) {
      const owned = await client.query(
        `SELECT m.id FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.user_id = $1 AND c.contact_id = $2 AND m.id = ANY($3::uuid[])`,
        [userId, contactId, body.messageIds],
      )
      validIds = owned.rows.map((row) => row.id as string)
    }
    const sortedIds = [...validIds].sort()
    const batchKey =
      sortedIds.length > 0
        ? createHash('sha256').update(sortedIds.join(',')).digest('hex')
        : null

    // 同一批消息已经生成过阶段：直接返回原记录，不重复写覆盖、不重复计数。
    if (batchKey) {
      const existing = await client.query(
        `SELECT ${STAGE_COLS} FROM archive_stages WHERE archive_id = $1 AND batch_key = $2`,
        [archive.id, batchKey],
      )
      const row = existing.rows[0] as Record<string, unknown> | undefined
      if (row) {
        await client.query('COMMIT')
        return c.json(ok({ item: rowToStage(row), duplicate: true, duplicateCount: 0 }))
      }
    }

    // 已确认分析过的消息数量：用于展示真实去重数量（uncertain 不算重复）。
    let alreadyAnalyzed = 0
    if (validIds.length > 0) {
      const known = await client.query(
        `SELECT message_id FROM archive_covered_messages
         WHERE archive_id = $1 AND status = 'analyzed' AND message_id = ANY($2::uuid[])`,
        [archive.id, validIds],
      )
      alreadyAnalyzed = known.rows.length
    }

    const nextIndex = await client.query(
      'SELECT COALESCE(MAX(stage_index), 0) + 1 AS next FROM archive_stages WHERE archive_id = $1',
      [archive.id],
    )
    const stageIndex = Number(nextIndex.rows[0]?.next ?? 1)
    const inserted = await client.query(
      `INSERT INTO archive_stages
        (user_id, archive_id, contact_id, stage_index, kind, range_start, range_end,
         message_count, duplicate_count, change_level, change_summary, report_id, provider, model,
         status, batch_key, message_ids, report_content, last_error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING ${STAGE_COLS}`,
      [
        userId,
        archive.id,
        contactId,
        stageIndex,
        body.kind,
        body.rangeStart ?? null,
        body.rangeEnd ?? null,
        validIds.length,
        alreadyAnalyzed,
        body.changeLevel,
        body.changeSummary ? JSON.stringify(body.changeSummary) : null,
        body.reportId ?? null,
        body.provider ?? null,
        body.model ?? null,
        body.status,
        batchKey,
        JSON.stringify(validIds),
        encryptJson(body.reportContent),
        body.lastError ?? null,
      ],
    )
    const stage = inserted.rows[0] as Record<string, unknown>

    if (validIds.length > 0 && body.status === 'completed') {
      // uncertain 被真正分析后转为 analyzed；stage_id 指向本次阶段。
      await client.query(
        `INSERT INTO archive_covered_messages (archive_id, message_id, stage_id, status)
         SELECT $1, m, $2, 'analyzed' FROM unnest($3::uuid[]) AS m
         ON CONFLICT (archive_id, message_id) DO UPDATE SET
           stage_id = EXCLUDED.stage_id,
           status = 'analyzed',
           covered_at = now()`,
        [archive.id, stage.id, validIds],
      )
    }

    if (body.status === 'completed') {
      await client.query(
        `UPDATE relationship_archives SET
           current_state = COALESCE($3, current_state),
           updated_at = now()
         WHERE id = $1 AND user_id = $2`,
        [
          archive.id,
          userId,
          body.currentState ? JSON.stringify(body.currentState) : null,
        ],
      )
    }
    await client.query('COMMIT')

    return c.json(
      ok({
        item: rowToStage(stage),
        duplicateCount: alreadyAnalyzed,
      }),
      201,
    )
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
})

/** 更新阶段结果：模型结果先落库（changeSummary/reportContent），便于失败后恢复、不重复调用模型。 */
archiveRoutes.patch('/:contactId/stages/:stageId', async (c) => {
  const userId = userIdOf(c)
  const body = z
    .object({
      reportId: z.string().uuid().nullish(),
      changeLevel: z.enum(['none', 'minor', 'partial', 'significant']).optional(),
      changeSummary: z.record(z.string(), z.unknown()).nullish(),
      reportContent: z.record(z.string(), z.unknown()).nullish(),
      currentState: z.record(z.string(), z.unknown()).nullish(),
      status: z.enum(['pending', 'completed', 'failed']).optional(),
      lastError: z.string().max(2000).nullish(),
    })
    .parse(await c.req.json())
  const result = await pool.query(
    `UPDATE archive_stages SET
       report_id = COALESCE($4, report_id),
       change_level = COALESCE($5, change_level),
       change_summary = COALESCE($6, change_summary),
       report_content = COALESCE($7, report_content),
       status = COALESCE($8, status),
       last_error = CASE WHEN $9::text IS NULL THEN last_error ELSE $9 END
     WHERE id = $1 AND user_id = $2 AND contact_id = $3
       AND (status <> 'completed' OR $8::text IS NULL OR $8::text = 'completed')
     RETURNING ${STAGE_COLS}`,
    [
      c.req.param('stageId'),
      userId,
      c.req.param('contactId'),
      body.reportId ?? null,
      body.changeLevel ?? null,
      body.changeSummary ? JSON.stringify(body.changeSummary) : null,
      encryptJson(body.reportContent),
      body.status ?? null,
      body.lastError ?? null,
    ],
  )
  const stage = result.rows[0] as Record<string, unknown> | undefined
  if (!stage) throw new AppError(errorCodes.notFound, '阶段记录不存在', 404)
  if (body.currentState) {
    await pool.query(
      `UPDATE relationship_archives SET current_state = $3, updated_at = now()
       WHERE user_id = $1 AND contact_id = $2`,
      [userId, c.req.param('contactId'), JSON.stringify(body.currentState)],
    )
  }
  return c.json(ok({ item: rowToStage(stage) }))
})
