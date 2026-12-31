import { matchesConversation, matchesMessage } from '../conversations/identity.js'
import { createHash, randomUUID } from 'node:crypto'

import { Hono } from 'hono'
import { z } from 'zod'

import { pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { decryptText, encryptText } from '../../lib/data-crypto.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { accountViewSql, platformOfQuery, platformSources, type Platform } from '../../lib/platform.js'

/**
 * 待办事项：手动新建 + 用户主动触发的聊天记录扫描结果。
 *
 * 约定：
 * - 模型只在前端由用户确认后调用；这里只保存结果，不会自动识别。
 * - 扫描结果先进入候选表，用户勾选并调用 accept 后才写入正式待办。
 * - 所有查询都以 user_id 过滤；证据消息必须真实属于当前用户。
 * - 去重键由「会话 + 归一化标题 + 证据消息」组成，证据变化会产生新键。
 */

const statusSchema = z.enum(['pending', 'completed', 'shelved'])
const categorySchema = z.enum([
  'study',
  'work',
  'client',
  'meeting',
  'material',
  'reply',
  'life',
  'other',
])
const taskKindSchema = z.enum(['explicit', 'promise', 'reply', 'followup', 'inferred'])
const confidenceSchema = z.enum(['high', 'medium', 'low'])
const sourceKindSchema = z.enum(['group', 'direct'])

const TODO_COLS = `id, title, description, status, category, due_at, note, source_kind,
  contact_id, conversation_id, source_name, proposer, evidence_message_ids, attribution,
  attribution_reason, confidence, origin, scan_id, dedupe_key, completed_at, shelved_at,
  created_at, updated_at`

const CANDIDATE_COLS = `id, scan_id, status, title, description, category, due_at, due_hint,
  source_kind, contact_id, conversation_id, source_name, proposer, task_kind, attribution,
  attribution_reason, confidence, evidence_message_ids, dedupe_key, todo_id, created_at, updated_at`

const BATCH_COLS = `id, status, provider, model, targets, "range", message_count, candidate_count,
  checkpoint, error, created_at, completed_at`

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function rowToTodo(r: Record<string, unknown>) {
  return {
    id: r.id,
    title: decryptText(r.title as string | null) ?? '',
    description: decryptText(r.description as string | null) ?? '',
    status: r.status,
    category: r.category,
    dueAt: r.due_at ?? null,
    note: decryptText(r.note as string | null),
    sourceKind: r.source_kind,
    contactId: r.contact_id ?? null,
    conversationId: r.conversation_id ?? null,
    sourceName: r.source_name ?? null,
    proposer: r.proposer ?? null,
    evidenceMessageIds: stringArray(r.evidence_message_ids),
    attribution: r.attribution,
    attributionReason: r.attribution_reason ?? null,
    confidence: r.confidence ?? null,
    origin: r.origin,
    scanId: r.scan_id ?? null,
    completedAt: r.completed_at ?? null,
    shelvedAt: r.shelved_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

interface CandidateRecord {
  id: string
  scanId: string
  status: string
  title: string
  description: string
  category: string
  dueAt: Date | null
  dueHint: string | null
  sourceKind: string
  contactId: string | null
  conversationId: string | null
  sourceName: string | null
  proposer: string | null
  taskKind: string
  attribution: string
  attributionReason: string | null
  confidence: string | null
  evidenceMessageIds: string[]
  dedupeKey: string
  todoId: string | null
  createdAt: unknown
  updatedAt: unknown
}

function rowToCandidate(r: Record<string, unknown>): CandidateRecord {
  return {
    id: r.id as string,
    scanId: r.scan_id as string,
    status: r.status as string,
    title: decryptText(r.title as string | null) ?? '',
    description: decryptText(r.description as string | null) ?? '',
    category: r.category as string,
    dueAt: (r.due_at as Date | null) ?? null,
    dueHint: (r.due_hint as string | null) ?? null,
    sourceKind: r.source_kind as string,
    contactId: (r.contact_id as string | null) ?? null,
    conversationId: (r.conversation_id as string | null) ?? null,
    sourceName: (r.source_name as string | null) ?? null,
    proposer: (r.proposer as string | null) ?? null,
    taskKind: r.task_kind as string,
    attribution: r.attribution as string,
    attributionReason: (r.attribution_reason as string | null) ?? null,
    confidence: (r.confidence as string | null) ?? null,
    evidenceMessageIds: stringArray(r.evidence_message_ids),
    dedupeKey: r.dedupe_key as string,
    todoId: (r.todo_id as string | null) ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function rowToBatch(r: Record<string, unknown>) {
  return {
    id: r.id,
    status: r.status,
    provider: r.provider ?? null,
    model: r.model ?? null,
    targets: Array.isArray(r.targets) ? r.targets : [],
    range: r.range ?? {},
    messageCount: Number(r.message_count ?? 0),
    candidateCount: Number(r.candidate_count ?? 0),
    checkpoint: r.checkpoint ?? {},
    error: r.error ?? null,
    createdAt: r.created_at,
    completedAt: r.completed_at ?? null,
  }
}

/** 归一化标题：忽略大小写、空白与标点，避免同一任务因措辞微调重复。 */
function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
}

/** 同一会话、同一任务内容、同一批证据视为同一事项。 */
function buildDedupeKey(conversationId: string, title: string, evidenceIds: string[]): string {
  const evidence = [...new Set(evidenceIds)].sort().join(',')
  return createHash('sha256')
    .update(`${conversationId}|${normalizeTitle(title)}|${evidence}`)
    .digest('hex')
}

async function assertConversationsOwned(
  userId: string,
  conversationIds: string[],
): Promise<Map<string, { id: string; contactId: string | null; title: string; kind: string; contactName: string | null }>> {
  if (conversationIds.length === 0) return new Map()
  const result = await pool.query(
    `SELECT c.id, c.contact_id, c.title, c.kind, c.external_id, ct.source, ct.external_id AS owner_key, ct.display_name AS contact_name
     FROM conversations c
     JOIN contacts ct ON ct.id = c.contact_id AND ct.user_id = c.user_id
     WHERE c.user_id = $1 AND c.id = ANY($2::uuid[])`,
    [userId, conversationIds],
  )
  const map = new Map<
    string,
    { id: string; contactId: string | null; title: string; kind: string; contactName: string | null }
  >()
  for (const row of result.rows as Array<Record<string, unknown>>) {
    if (!matchesConversation(row.source, row.owner_key, row.external_id, row.kind)) continue
    map.set(row.id as string, {
      id: row.id as string,
      contactId: (row.contact_id as string | null) ?? null,
      title: row.title as string,
      kind: row.kind as string,
      contactName: (row.contact_name as string | null) ?? null,
    })
  }
  if (map.size !== new Set(conversationIds).size) {
    throw new AppError(errorCodes.notFound, '部分会话不存在或不属于当前用户', 404)
  }
  return map
}

/** 联系人必须属于当前用户，避免把其它用户的数据写进待办来源。 */
async function assertContactsOwned(userId: string, contactIds: string[]): Promise<void> {
  const unique = [...new Set(contactIds.filter(Boolean))]
  if (unique.length === 0) return
  const result = await pool.query<{ id: string }>(
    'SELECT id FROM contacts WHERE user_id = $1 AND id = ANY($2::uuid[])',
    [userId, unique],
  )
  if (result.rows.length !== unique.length) {
    throw new AppError(errorCodes.notFound, '部分联系人不存在或不属于当前用户', 404)
  }
}

// Use the transaction connection for every check, including PGlite's single connection.
async function verifyEvidence(
  client: import('pg').PoolClient, userId: string,
  item: Pick<ReturnType<typeof rowToCandidate>, 'conversationId' | 'contactId' | 'sourceKind' | 'evidenceMessageIds'>,
  range?: z.infer<typeof scanRangeSchema>,
) {
  const ids = [...new Set(item.evidenceMessageIds)]
  if (!ids.length || !item.contactId || !item.conversationId) return false
  const result = await client.query(
    `SELECT m.id, m.external_id AS message_key, m.metadata, v.external_id, ct.external_id AS owner_key, ct.source
     FROM messages m JOIN conversations v ON v.id=m.conversation_id AND v.user_id=m.user_id
     JOIN contacts ct ON ct.id=v.contact_id AND ct.user_id=v.user_id
     WHERE m.user_id=$1 AND v.id=$2 AND v.contact_id=$3 AND v.kind=$4 AND m.id=ANY($5::uuid[])
       AND ($6::timestamptz IS NULL OR m.sent_at >= $6)
       AND ($7::timestamptz IS NULL OR m.sent_at <= $7) FOR SHARE`,
    [userId, item.conversationId, item.contactId, item.sourceKind, ids,
      range?.mode === 'custom' ? range.start : null, range?.mode === 'custom' ? range.end : null],
  )
  return result.rows.length === ids.length && result.rows.every(row =>
    matchesConversation(row.source, row.owner_key, row.external_id, item.sourceKind) &&
    matchesMessage(row.source, row.external_id, row.message_key, row.metadata))
}

const dueAtSchema = z.coerce.date().nullish()

const createTodoSchema = z.object({
  contactId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(4000).optional().default(''),
  dueAt: dueAtSchema,
  category: categorySchema.optional().default('other'),
  note: z.string().max(2000).nullish(),
})

const updateTodoSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(4000).optional(),
  dueAt: dueAtSchema,
  category: categorySchema.optional(),
  note: z.string().max(2000).nullish(),
  status: statusSchema.optional(),
})

const scanRangeSchema = z.union([
  z.object({ mode: z.literal('all') }),
  z.object({
    mode: z.literal('custom'),
    start: z.string().datetime(),
    end: z.string().datetime(),
  }),
])

const targetIdsSchema = z.object({
  targets: z.array(z.object({ conversationId: z.string().uuid() })).min(1).max(50),
  range: scanRangeSchema,
})

const scanTargetSnapshotSchema = z.object({
  conversationId: z.string().uuid(),
  contactId: z.string().uuid().nullish(),
  name: z.string().max(200),
  kind: sourceKindSchema,
  messageCount: z.number().int().min(0).default(0),
})

const createBatchSchema = z.object({
  targets: z.array(scanTargetSnapshotSchema).min(1).max(50),
  range: scanRangeSchema,
  provider: z.string().max(100).nullish(),
  model: z.string().max(200).nullish(),
  messageCount: z.number().int().min(0).default(0),
})

const candidateInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(4000).optional().default(''),
  category: categorySchema.default('other'),
  dueAt: dueAtSchema,
  dueHint: z.string().max(200).nullish(),
  sourceKind: sourceKindSchema,
  contactId: z.string().uuid().nullish(),
  conversationId: z.string().uuid(),
  sourceName: z.string().max(200).nullish(),
  proposer: z.string().max(200).nullish(),
  taskKind: taskKindSchema,
  attribution: z.enum(['user', 'uncertain']),
  attributionReason: z.string().max(1000).nullish(),
  confidence: confidenceSchema.nullish(),
  evidenceMessageIds: z.array(z.string().uuid()).max(200).default([]),
})

const saveCandidatesSchema = z.object({
  items: z.array(candidateInputSchema).max(200),
})

const updateBatchSchema = z.object({
  status: z.enum(['running', 'paused', 'stopped', 'completed', 'failed', 'cancelled']),
  error: z.string().max(2000).nullish(),
  candidateCount: z.number().int().min(0).optional(),
  checkpoint: z
    .object({
      targetIndex: z.number().int().min(0).optional(),
      chunkIndex: z.number().int().min(0).optional(),
      processed: z.number().int().min(0).optional(),
    })
    .optional(),
})

const updateCandidateSchema = z.object({
  status: z.literal('ignored'),
})

const acceptCandidateSchema = z.object({
  items: z
    .array(
      z.object({
        candidateId: z.string().uuid(),
        title: z.string().trim().min(1).max(200).optional(),
        description: z.string().max(4000).optional(),
        dueAt: dueAtSchema,
        category: categorySchema.optional(),
        note: z.string().max(2000).nullish(),
      }),
    )
    .min(1)
    .max(500),
})

export const todoRoutes = new Hono<AppEnv>()

todoRoutes.use('*', requireAuth)

/* -------------------------------------------------------------------------- */
/* 统计与扫描对象                                                              */
/* -------------------------------------------------------------------------- */

function todoScope(platform: Platform | null, view: string | undefined, params: unknown[]) {
  if (view !== undefined) {
    const condition = accountViewSql(platform, view, params)
    return `(${view === 'local' ? 'contact_id IS NULL OR ' : ''}contact_id IN (
      SELECT ct.id FROM contacts ct WHERE ct.user_id=$1 AND ${condition}
    ))`
  }
  if (!platform) return ''
  params.push(platformSources(platform))
  return `(contact_id IS NULL OR contact_id IN (
    SELECT id FROM contacts WHERE user_id=$1 AND source=ANY($${params.length})
  ))`
}

todoRoutes.get('/counts', async (c) => {
  const platform = platformOfQuery(c.req.query('platform'))
  const params: unknown[] = [userIdOf(c)]
  const filter = todoScope(platform, c.req.query('view'), params)
  let scope = filter ? ' AND ' + filter : ''
  const owner = c.req.query('contactId')
  if (owner) {
    params.push(z.string().uuid().parse(owner))
    scope += ' AND contact_id = $' + params.length
  }
  const result = await pool.query(
    `SELECT
       count(*) FILTER (WHERE status = 'pending')::int AS pending,
       count(*) FILTER (WHERE status = 'shelved')::int AS shelved,
       count(*) FILTER (WHERE status = 'completed')::int AS completed,
       count(*) FILTER (
         WHERE status = 'pending' AND due_at IS NOT NULL AND due_at <= now() + interval '7 days'
       )::int AS upcoming
     FROM todos WHERE user_id = $1${scope}`,
    params,
  )
  const row = (result.rows[0] ?? {}) as Record<string, unknown>
  const pending = Number(row.pending ?? 0)
  const shelved = Number(row.shelved ?? 0)
  return c.json(
    ok({
      pending,
      shelved,
      completed: Number(row.completed ?? 0),
      upcoming: Number(row.upcoming ?? 0),
      // 红点由未完成（含搁置）数量决定，查看页面不会改变这个值。
      uncompleted: pending + shelved,
    }),
  )
})

/** 已导入的群聊与联系人（按会话聚合），供扫描对象选择。 */
todoRoutes.get('/targets', async (c) => {
  const userId = userIdOf(c)
  const platform = platformOfQuery(c.req.query('platform'))
  const targetParams: unknown[] = [userId]
  let targetWhere = 'c.user_id = $1'
  const view = c.req.query('view')
  if (view !== undefined) {
    targetWhere += ' AND ' + accountViewSql(platform, view, targetParams)
  } else if (platform) {
    targetParams.push(platformSources(platform))
    targetWhere += ` AND (c.contact_id IS NULL OR ct.source = ANY($${targetParams.length}))`
  }
  const owner = z.uuid().optional().parse(c.req.query('contactId'))
  if (owner) {
    targetParams.push(owner)
    targetWhere += ' AND c.contact_id = $' + targetParams.length
  }
  const [conversationRows, senderRows] = await Promise.all([
    pool.query(
      `SELECT c.id, c.contact_id, c.title, c.kind, c.external_id, ct.source, ct.external_id AS owner_key, ct.display_name AS contact_name,
              count(m.id)::int AS message_count, min(m.sent_at) AS first_at, max(m.sent_at) AS last_at
       FROM conversations c
       JOIN contacts ct ON ct.id = c.contact_id AND ct.user_id=c.user_id
       LEFT JOIN messages m ON m.conversation_id = c.id AND m.user_id = c.user_id
       WHERE ${targetWhere}
       GROUP BY c.id, ct.display_name, ct.source, ct.external_id
       ORDER BY max(m.sent_at) DESC NULLS LAST, c.updated_at DESC`,
      targetParams,
    ),
    pool.query(
      `SELECT conversation_id, sender_name, sender_is_self, count(*)::int AS count
       FROM messages m
       JOIN conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id
       JOIN contacts ct ON ct.id=c.contact_id AND ct.user_id=c.user_id
       WHERE ${targetWhere} AND sender_name IS NOT NULL AND sender_name <> ''
       GROUP BY conversation_id, sender_name, sender_is_self`,
      targetParams,
    ),
  ])

  const selfAliases = new Map<string, Set<string>>()
  const participants = new Map<string, Array<{ name: string; count: number }>>()
  for (const row of senderRows.rows as Array<Record<string, unknown>>) {
    const conversationId = row.conversation_id as string
    const name = String(row.sender_name)
    if (row.sender_is_self === true) {
      const set = selfAliases.get(conversationId) ?? new Set<string>()
      set.add(name)
      selfAliases.set(conversationId, set)
    } else {
      const list = participants.get(conversationId) ?? []
      list.push({ name, count: Number(row.count ?? 0) })
      participants.set(conversationId, list)
    }
  }

  const items = (conversationRows.rows as Array<Record<string, unknown>>)
    .filter((row) => Number(row.message_count ?? 0) > 0 && matchesConversation(row.source, row.owner_key, row.external_id, row.kind))
    .map((row) => {
      const conversationId = row.id as string
      const kind = row.kind === 'group' ? 'group' : 'direct'
      const name =
        kind === 'group'
          ? String(row.contact_name ?? row.title ?? '群聊')
          : String(row.contact_name ?? row.title ?? '联系人')
      return {
        conversationId,
        contactId: (row.contact_id as string | null) ?? null,
        name,
        kind,
        messageCount: Number(row.message_count ?? 0),
        firstAt: row.first_at ?? null,
        lastAt: row.last_at ?? null,
        selfAliases: [...(selfAliases.get(conversationId) ?? [])].slice(0, 10),
        participants: (participants.get(conversationId) ?? [])
          .sort((a, b) => b.count - a.count)
          .slice(0, 10)
          .map((item) => item.name),
      }
    })

  return c.json(ok({ items }))
})

/** 扫描前估算：只统计真实消息数量，不调用模型。 */
todoRoutes.post('/scan/estimate', async (c) => {
  const userId = userIdOf(c)
  const body = targetIdsSchema.parse(await c.req.json())
  const conversationIds = body.targets.map((item) => item.conversationId)
  const conversations = await assertConversationsOwned(userId, conversationIds)

  const params: unknown[] = [userId, conversationIds]
  let dateFilter = ''
  if (body.range.mode === 'custom') {
    const start = new Date(body.range.start)
    const end = new Date(body.range.end)
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
      throw new AppError(errorCodes.validation, '请选择有效的开始与结束时间')
    }
    params.push(start, end)
    dateFilter = ' AND sent_at >= $3 AND sent_at <= $4'
  }

  const stats = await pool.query(
    `SELECT conversation_id, count(*)::int AS count, min(sent_at) AS first_at, max(sent_at) AS last_at
     FROM messages
     WHERE user_id = $1 AND conversation_id = ANY($2::uuid[])${dateFilter}
     GROUP BY conversation_id`,
    params,
  )
  const statsById = new Map<string, Record<string, unknown>>()
  for (const row of stats.rows as Array<Record<string, unknown>>) {
    statsById.set(row.conversation_id as string, row)
  }

  const items = conversationIds.map((conversationId) => {
    const conversation = conversations.get(conversationId)!
    const stat = statsById.get(conversationId)
    const kind = conversation.kind === 'group' ? 'group' : 'direct'
    return {
      conversationId,
      contactId: conversation.contactId,
      name:
        kind === 'group'
          ? (conversation.contactName ?? conversation.title)
          : (conversation.contactName ?? conversation.title),
      kind,
      messageCount: Number(stat?.count ?? 0),
      firstAt: stat?.first_at ?? null,
      lastAt: stat?.last_at ?? null,
    }
  })

  // 历史扫描记录：帮助用户判断同一对象/范围是否已经扫描过。
  const historyResult = await pool.query(
    `SELECT id, status, targets, "range", provider, model, message_count, candidate_count,
            checkpoint, created_at, completed_at
     FROM todo_scan_batches
     WHERE user_id = $1
     ORDER BY created_at DESC
     LIMIT 30`,
    [userId],
  )
  const history = (historyResult.rows as Array<Record<string, unknown>>)
    .filter((row) => {
      const targets = Array.isArray(row.targets) ? row.targets : []
      return targets.length > 0 && targets.every((target) =>
        conversationIds.includes((target as { conversationId?: string }).conversationId ?? ''),
      )
    })
    .map((row) => ({
      id: row.id,
      status: row.status,
      targets: row.targets,
      range: row.range,
      provider: row.provider ?? null,
      model: row.model ?? null,
      messageCount: Number(row.message_count ?? 0),
      candidateCount: Number(row.candidate_count ?? 0),
      checkpoint: row.checkpoint ?? {},
      createdAt: row.created_at,
      completedAt: row.completed_at ?? null,
    }))

  return c.json(
    ok({
      items,
      total: items.reduce((sum, item) => sum + item.messageCount, 0),
      history,
    }),
  )
})

/* -------------------------------------------------------------------------- */
/* 扫描批次                                                                    */
/* -------------------------------------------------------------------------- */

todoRoutes.get('/scans', async (c) => {
  const userId = userIdOf(c)
  const limit = Math.min(Number(c.req.query('limit') ?? 30) || 30, 100)
  const owner = z.uuid().optional().parse(c.req.query('contactId'))
  const params: unknown[] = [userId, limit, owner ?? null]
  const view = c.req.query('view')
  const scope = view === undefined ? '' : ` AND jsonb_array_length(targets)>0 AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(targets) t WHERE NOT EXISTS (
      SELECT 1 FROM contacts ct WHERE ct.user_id=$1 AND ct.id::text=t->>'contactId'
        AND ${accountViewSql(platformOfQuery(c.req.query('platform')), view, params)}
    ))`
  const result = await pool.query(
    `SELECT ${BATCH_COLS} FROM todo_scan_batches
     WHERE user_id = $1 AND ($3::text IS NULL OR (jsonb_array_length(targets)>0 AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(targets) t WHERE t->>'contactId' IS DISTINCT FROM $3::text
     )))${scope} ORDER BY created_at DESC LIMIT $2`,
    params,
  )
  return c.json(ok({ items: result.rows.map((row) => rowToBatch(row as Record<string, unknown>)) }))
})

todoRoutes.post('/scans', async (c) => {
  const userId = userIdOf(c)
  const body = createBatchSchema.parse(await c.req.json())
  const owned = await assertConversationsOwned(
    userId,
    body.targets.map((target) => target.conversationId),
  )
  for (const target of body.targets) {
    const conversation = owned.get(target.conversationId)
    if (!target.contactId || conversation?.contactId !== target.contactId || conversation.kind !== target.kind)
      throw new AppError(errorCodes.validation, '扫描目标与联系人或会话类型不一致')
  }
  await assertContactsOwned(
    userId,
    body.targets
      .map((target) => target.contactId)
      .filter((id): id is string => typeof id === 'string'),
  )
  const result = await pool.query(
    `INSERT INTO todo_scan_batches (user_id, status, provider, model, targets, "range", message_count)
     VALUES ($1, 'running', $2, $3, $4, $5, $6)
     RETURNING ${BATCH_COLS}`,
    [
      userId,
      body.provider ?? null,
      body.model ?? null,
      JSON.stringify(body.targets),
      JSON.stringify(body.range),
      body.messageCount,
    ],
  )
  return c.json(ok({ item: rowToBatch(result.rows[0] as Record<string, unknown>) }), 201)
})

todoRoutes.patch('/scans/:id', async (c) => {
  const userId = userIdOf(c)
  const body = updateBatchSchema.parse(await c.req.json())
  const result = await pool.query(
    `UPDATE todo_scan_batches SET
       status = $3,
       error = $4,
       candidate_count = (SELECT count(*) FROM todo_scan_candidates WHERE scan_id=$1 AND user_id=$2),
       checkpoint = COALESCE($5::jsonb, checkpoint),
       completed_at = CASE WHEN $3 IN ('running', 'paused') THEN NULL ELSE now() END
     WHERE id = $1 AND user_id = $2
     RETURNING ${BATCH_COLS}`,
    [
      c.req.param('id'),
      userId,
      body.status,
      body.error ?? null,
      body.checkpoint ? JSON.stringify(body.checkpoint) : null,
    ],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '扫描记录不存在', 404)
  return c.json(ok({ item: rowToBatch(row as Record<string, unknown>) }))
})

/** 保存一个分块识别出的候选；重复键直接跳过，不产生重复事项。 */
todoRoutes.post('/scans/:id/candidates', async (c) => {
  const userId = userIdOf(c)
  const scanId = c.req.param('id')
  const body = saveCandidatesSchema.parse(await c.req.json())

  const client = await pool.connect()
  let inserted = 0
  let duplicates = 0
  try {
    await client.query('BEGIN')
    const batch = await client.query(
      'SELECT targets, "range" FROM todo_scan_batches WHERE id=$1 AND user_id=$2 FOR UPDATE',
      [scanId, userId],
    )
    const row = batch.rows[0]
    if (!row) throw new AppError(errorCodes.notFound, '扫描记录不存在', 404)
    const targets = createBatchSchema.shape.targets.parse(row.targets)
    const range = scanRangeSchema.parse(row.range)
    for (const item of body.items) {
      const target = targets.find(t => t.conversationId === item.conversationId &&
        t.contactId === item.contactId && t.kind === item.sourceKind)
      if (!target || !item.contactId || !await verifyEvidence(client, userId, { ...item, contactId: item.contactId }, range))
        throw new AppError(errorCodes.validation, '候选证据与本次扫描范围不符，本批未保存')
      const evidence = [...new Set(item.evidenceMessageIds)]
      const dedupeKey = buildDedupeKey(item.conversationId, item.title, evidence)
      const result = await client.query(
        `INSERT INTO todo_scan_candidates
           (user_id, scan_id, title, description, category, due_at, due_hint, source_kind,
            contact_id, conversation_id, source_name, proposer, task_kind, attribution,
            attribution_reason, confidence, evidence_message_ids, dedupe_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::uuid[], $18)
         ON CONFLICT (user_id, dedupe_key) DO NOTHING
         RETURNING id`,
        [
          userId,
          scanId,
          encryptText(item.title),
          encryptText(item.description),
          item.category,
          item.dueAt ?? null,
          item.dueHint ?? null,
          item.sourceKind,
          item.contactId ?? null,
          item.conversationId,
          target.name,
          item.proposer ?? null,
          item.taskKind,
          item.attribution,
          item.attributionReason ?? null,
          item.confidence ?? null,
          evidence,
          dedupeKey,
        ],
      )
      if (result.rows.length > 0) inserted += 1
      else duplicates += 1
    }

    if (inserted > 0) {
      await client.query(
        'UPDATE todo_scan_batches SET candidate_count = candidate_count + $3 WHERE id = $1 AND user_id = $2',
        [scanId, userId, inserted],
      )
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  return c.json(ok({ inserted, duplicates, skipped: 0 }))
})

/* -------------------------------------------------------------------------- */
/* 待确认候选                                                                  */
/* -------------------------------------------------------------------------- */

todoRoutes.get('/candidates', async (c) => {
  const userId = userIdOf(c)
  const status = c.req.query('status') ?? 'pending'
  if (status !== 'pending' && status !== 'added' && status !== 'ignored') {
    throw new AppError(errorCodes.validation, '候选状态不正确')
  }
  const offset = Math.max(0, Math.trunc(Number(c.req.query('offset')) || 0))
  const limit = Math.min(Number(c.req.query('limit') ?? 200) || 200, 500)
  const platform = platformOfQuery(c.req.query('platform'))
  const params: unknown[] = [userId, status]
  const filter = todoScope(platform, c.req.query('view'), params)
  let scope = filter ? ' AND ' + filter : ''
  const owner = c.req.query('contactId')
  if (owner) {
    params.push(z.string().uuid().parse(owner))
    scope += ' AND contact_id = $' + params.length
  }
  params.push(limit, offset)
  const result = await pool.query(
    `SELECT ${CANDIDATE_COLS} FROM todo_scan_candidates
     WHERE user_id = $1 AND status = $2${scope}
     ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  return c.json(ok({ items: result.rows.map((row) => rowToCandidate(row as Record<string, unknown>)) }))
})

todoRoutes.patch('/candidates/:id', async (c) => {
  const body = updateCandidateSchema.parse(await c.req.json())
  const result = await pool.query(
    `UPDATE todo_scan_candidates SET status = $3, updated_at = now()
     WHERE id = $1 AND user_id = $2 AND status = 'pending'
     RETURNING ${CANDIDATE_COLS}`,
    [c.req.param('id'), userIdOf(c), body.status],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '待确认事项不存在或已处理', 404)
  return c.json(ok({ item: rowToCandidate(row as Record<string, unknown>) }))
})

/** 用户勾选后，把候选转为正式待办；逐条校验证据与归属。 */
todoRoutes.post('/candidates/accept', async (c) => {
  const userId = userIdOf(c)
  const body = acceptCandidateSchema.parse(await c.req.json())

  const client = await pool.connect()
  const accepted: Array<{ candidateId: string; todoId: string; existing: boolean }> = []
  const skipped: Array<{ candidateId: string; reason: string }> = []
  try {
    await client.query('BEGIN')
    for (const item of body.items) {
      const candidateResult = await client.query(
        `SELECT ${CANDIDATE_COLS} FROM todo_scan_candidates
         WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'added')
         FOR UPDATE`,
        [item.candidateId, userId],
      )
      const raw = candidateResult.rows[0] as Record<string, unknown> | undefined
      if (!raw) {
        skipped.push({ candidateId: item.candidateId, reason: '事项不存在或已处理' })
        continue
      }
      const candidate = rowToCandidate(raw)
      const evidence = candidate.evidenceMessageIds
      if (candidate.status === 'added') {
        const found = await client.query('SELECT id FROM todos WHERE id=$1 AND user_id=$2 AND contact_id=$3',
          [candidate.todoId, userId, candidate.contactId])
        if (candidate.todoId && found.rows.length) accepted.push({candidateId: item.candidateId, todoId: candidate.todoId, existing: true})
        else skipped.push({candidateId: item.candidateId, reason: '已处理的待办不存在，未重复创建'})
        continue
      }
      if (!await verifyEvidence(client, userId, candidate)) {
        skipped.push({ candidateId: item.candidateId, reason: '原始聊天证据归属待核对' })
        continue
      }

      const title = item.title ?? candidate.title
      const description = item.description ?? candidate.description
      const category = item.category ?? candidate.category
      const dueAt = item.dueAt !== undefined ? item.dueAt : candidate.dueAt
      const note = item.note ?? null
      const dedupeKey = candidate.dedupeKey ?? buildDedupeKey(candidate.conversationId ?? '', title, evidence)

      const inserted = await client.query(
        `INSERT INTO todos
           (user_id, title, description, status, category, due_at, note, source_kind,
            contact_id, conversation_id, source_name, proposer, evidence_message_ids, attribution,
            attribution_reason, confidence, origin, scan_id, dedupe_key)
         VALUES ($1, $2, $3, 'pending', $4, $5, $6, $7, $8, $9, $10, $11, $12::uuid[], $13, $14, $15, 'scan', $16, $17)
         ON CONFLICT (user_id, dedupe_key) DO NOTHING
         RETURNING id`,
        [
          userId,
          encryptText(title),
          encryptText(description),
          category,
          dueAt,
          encryptText(note),
          candidate.sourceKind,
          candidate.contactId,
          candidate.conversationId,
          candidate.sourceName,
          candidate.proposer,
          evidence,
          candidate.attribution,
          candidate.attributionReason,
          candidate.confidence,
          candidate.scanId,
          dedupeKey,
        ],
      )

      let todoId = (inserted.rows[0] as { id?: string } | undefined)?.id ?? null
      let existing = false
      if (!todoId) {
        const existed = await client.query(
          'SELECT id FROM todos WHERE user_id = $1 AND dedupe_key = $2',
          [userId, dedupeKey],
        )
        todoId = (existed.rows[0] as { id?: string } | undefined)?.id ?? null
        existing = Boolean(todoId)
      }
      if (!todoId) {
        skipped.push({ candidateId: item.candidateId, reason: '创建待办失败' })
        continue
      }

      await client.query(
        `UPDATE todo_scan_candidates SET status = 'added', todo_id = $3, updated_at = now()
         WHERE id = $1 AND user_id = $2`,
        [item.candidateId, userId, todoId],
      )
      accepted.push({ candidateId: item.candidateId, todoId, existing })
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  return c.json(ok({ accepted, skipped }))
})

/* -------------------------------------------------------------------------- */
/* 正式待办                                                                    */
/* -------------------------------------------------------------------------- */

todoRoutes.get('/', async (c) => {
  const userId = userIdOf(c)
  const limit = Math.min(Number(c.req.query('limit') ?? 200) || 200, 500)
  const offset = Math.max(Number(c.req.query('offset') ?? 0) || 0, 0)
  const filter = c.req.query('status') ?? 'all'
  const category = c.req.query('category')
  const contactId = c.req.query('contactId')
  const platform = platformOfQuery(c.req.query('platform'))

  const where: string[] = ['user_id = $1']
  const params: unknown[] = [userId]

  const scope = todoScope(platform, c.req.query('view'), params)
  if (scope) where.push(scope)
  if (filter === 'pending' || filter === 'completed' || filter === 'shelved') {
    params.push(filter)
    where.push(`status = $${params.length}`)
  } else if (filter === 'upcoming') {
    where.push(`status = 'pending' AND due_at IS NOT NULL AND due_at <= now() + interval '7 days'`)
  } else if (filter !== 'all') {
    throw new AppError(errorCodes.validation, '待办筛选状态不正确')
  }
  if (category) {
    const parsed = categorySchema.safeParse(category)
    if (!parsed.success) throw new AppError(errorCodes.validation, '任务类别不正确')
    params.push(parsed.data)
    where.push(`category = $${params.length}`)
  }
  if (contactId) {
    const parsed = z.string().uuid().safeParse(contactId)
    if (!parsed.success) throw new AppError(errorCodes.validation, '联系人 ID 不正确')
    params.push(parsed.data)
    where.push(`contact_id = $${params.length}`)
  }
  params.push(limit, offset)

  const result = await pool.query(
    `SELECT ${TODO_COLS} FROM todos
     WHERE ${where.join(' AND ')}
     ORDER BY due_at ASC NULLS LAST, created_at DESC, id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  return c.json(
    ok({
      items: result.rows.map((row) => rowToTodo(row as Record<string, unknown>)),
      total: result.rows.length,
    }),
  )
})

todoRoutes.post('/', async (c) => {
  const userId = userIdOf(c)
  const body = createTodoSchema.parse(await c.req.json())
  if (body.contactId) await assertContactsOwned(userId, [body.contactId])
  const result = await pool.query(
    `INSERT INTO todos
       (user_id, title, description, status, category, due_at, note, source_kind, origin, dedupe_key, contact_id)
     VALUES ($1, $2, $3, 'pending', $4, $5, $6, 'manual', 'manual', $7, $8)
     RETURNING ${TODO_COLS}`,
    [
      userId,
      encryptText(body.title),
      encryptText(body.description),
      body.category,
      body.dueAt ?? null,
      encryptText(body.note ?? null),
      `manual:${randomUUID()}`, body.contactId ?? null,
    ],
  )
  return c.json(ok({ item: rowToTodo(result.rows[0] as Record<string, unknown>) }), 201)
})

todoRoutes.patch('/:id', async (c) => {
  const userId = userIdOf(c)
  const raw = (await c.req.json()) as Record<string, unknown>
  const body = updateTodoSchema.parse(raw)
  const dueProvided = Object.prototype.hasOwnProperty.call(raw, 'dueAt')
  const noteProvided = Object.prototype.hasOwnProperty.call(raw, 'note')
  const result = await pool.query(
    `UPDATE todos SET
       title = COALESCE($3, title),
       description = COALESCE($4, description),
       category = COALESCE($5, category),
       due_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE due_at END,
       note = CASE WHEN $8::boolean THEN $9 ELSE note END,
       status = COALESCE($10, status),
       completed_at = CASE
         WHEN $10 = 'completed' THEN COALESCE(completed_at, now())
         WHEN $10 IS NULL THEN completed_at
         ELSE NULL END,
       shelved_at = CASE
         WHEN $10 = 'shelved' THEN now()
         WHEN $10 IS NULL THEN shelved_at
         ELSE NULL END,
       updated_at = now()
     WHERE id = $1 AND user_id = $2
     RETURNING ${TODO_COLS}`,
    [
      c.req.param('id'),
      userId,
      encryptText(body.title ?? null),
      encryptText(body.description ?? null),
      body.category ?? null,
      dueProvided,
      body.dueAt ?? null,
      noteProvided,
      encryptText(body.note ?? null),
      body.status ?? null,
    ],
  )
  const row = result.rows[0]
  if (!row) throw new AppError(errorCodes.notFound, '待办不存在', 404)
  return c.json(ok({ item: rowToTodo(row as Record<string, unknown>) }))
})

todoRoutes.delete('/:id', async (c) => {
  const result = await pool.query(
    'DELETE FROM todos WHERE id = $1 AND user_id = $2 RETURNING id',
    [c.req.param('id'), userIdOf(c)],
  )
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '待办不存在', 404)
  return c.json(ok({ success: true }))
})
