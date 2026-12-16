import { createHash } from 'node:crypto'

import type { PoolClient } from 'pg'

import { pool } from '../../db/pool.js'
import { decryptJson, decryptText, encryptJson, encryptText } from '../../lib/data-crypto.js'
import { recordAudit } from '../../lib/audit.js'
import { AppError, errorCodes } from '../../lib/errors.js'

/**
 * 长期记忆服务。
 *
 * 三层归属：
 * - self：我的个人画像（不绑定联系人）；
 * - contact：联系人画像（必须绑定联系人）；
 * - relationship：关系记忆（必须绑定联系人）。
 *
 * 约束：
 * - 所有读写按 user_id 隔离；联系人与关系记忆再按 contact_id 隔离，绝不按昵称匹配；
 * - 正文与画像加密，分类/状态/可信度/证据 ID 保持明文用于筛选与回溯；
 * - AI 推断不能覆盖用户确认或用户纠正的内容；重要变化先写入版本表；
 * - 记忆删除后立即重新整理画像，避免画像继续引用已删除内容。
 */

export const MEMORY_SCOPES = ['self', 'contact', 'relationship'] as const
export type MemoryScope = (typeof MEMORY_SCOPES)[number]

export const MEMORY_STATUSES = ['confirmed', 'observed', 'inferred', 'pending'] as const
export type MemoryStatus = (typeof MEMORY_STATUSES)[number]

export const MEMORY_CONFIDENCES = ['high', 'medium', 'low'] as const
export type MemoryConfidence = (typeof MEMORY_CONFIDENCES)[number]

export const MEMORY_CATEGORIES = [
  'expression_style',
  'communication_habit',
  'preference',
  'important_event',
  'interaction_pattern',
  'relationship_change',
  'unmet_need',
  'boundary',
  'commitment',
  'other',
] as const
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number]

export const memoryCategoryLabels: Record<MemoryCategory, string> = {
  expression_style: '表达风格',
  communication_habit: '沟通习惯',
  preference: '兴趣偏好',
  important_event: '重要事件',
  interaction_pattern: '互动模式',
  relationship_change: '关系变化',
  unmet_need: '需求与期待',
  boundary: '边界与底线',
  commitment: '承诺与约定',
  other: '其他',
}

export const memoryStatusLabels: Record<MemoryStatus, string> = {
  confirmed: '已确认',
  observed: '长期观察',
  inferred: 'AI 推断',
  pending: '尚待确认',
}

export const memoryConfidenceLabels: Record<MemoryConfidence, string> = {
  high: '较高',
  medium: '中等',
  low: '较低',
}

export const memoryScopeLabels: Record<MemoryScope, string> = {
  self: '我的画像',
  contact: '联系人画像',
  relationship: '关系记忆',
}

export interface MemoryEntry {
  id: string
  scope: MemoryScope
  contactId: string | null
  category: MemoryCategory
  categoryLabel: string
  content: string
  detail: string | null
  status: MemoryStatus
  statusLabel: string
  confidence: MemoryConfidence
  confidenceLabel: string
  origin: 'ai' | 'user' | 'import'
  sourceKind: string | null
  sourceId: string | null
  evidenceMessageIds: string[]
  observedAt: string
  confirmedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface MemoryCandidate {
  scope: MemoryScope
  category: MemoryCategory
  content: string
  detail?: string | null
  status?: MemoryStatus
  confidence?: MemoryConfidence
  evidenceMessageIds?: string[]
}

export interface ApplyUpdateInput {
  contactId: string | null
  sourceKind: string
  sourceId: string
  candidates: MemoryCandidate[]
  coveredMessageIds: string[]
}

export interface ApplyUpdateResult {
  duplicate: boolean
  created: number
  updated: number
  skipped: number
  pending: number
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
}

function dedupeKey(text: string): string {
  return createHash('sha256').update(normalizeText(text)).digest('hex').slice(0, 40)
}

function bigrams(value: string): Set<string> {
  const set = new Set<string>()
  if (value.length < 2) {
    if (value) set.add(value)
    return set
  }
  for (let i = 0; i < value.length - 1; i += 1) set.add(value.slice(i, i + 2))
  return set
}

/** 中文短句用 bigram Dice 系数判断是否在讲同一件事。 */
export function textSimilarity(a: string, b: string): number {
  const left = normalizeText(a)
  const right = normalizeText(b)
  if (!left || !right) return 0
  if (left === right) return 1
  if (left.length < 2 || right.length < 2) return 0
  const A = bigrams(left)
  const B = bigrams(right)
  let intersection = 0
  for (const item of A) if (B.has(item)) intersection += 1
  return (2 * intersection) / (A.size + B.size)
}

function cleanText(value: string, max: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, max)
}

function parseEvidence(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = value.filter((item): item is string => typeof item === 'string')
  return Array.from(new Set(ids)).slice(0, 200)
}

function rowToMemory(row: Record<string, unknown>): MemoryEntry {
  const category = row.category as MemoryCategory
  const status = row.status as MemoryStatus
  const confidence = row.confidence as MemoryConfidence
  return {
    id: String(row.id),
    scope: row.scope as MemoryScope,
    contactId: (row.contact_id as string | null) ?? null,
    category,
    categoryLabel: memoryCategoryLabels[category] ?? category,
    content: decryptText(row.content as string | null) ?? '',
    detail: decryptText((row.detail as string | null) ?? null),
    status,
    statusLabel: memoryStatusLabels[status] ?? status,
    confidence,
    confidenceLabel: memoryConfidenceLabels[confidence] ?? confidence,
    origin: row.origin as 'ai' | 'user' | 'import',
    sourceKind: (row.source_kind as string | null) ?? null,
    sourceId: (row.source_id as string | null) ?? null,
    evidenceMessageIds: parseEvidence(row.evidence_message_ids),
    observedAt: String(row.observed_at),
    confirmedAt: (row.confirmed_at as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

const MEMORY_COLS = `id, scope, contact_id, category, content, detail, status, confidence,
  origin, source_kind, source_id, evidence_message_ids, observed_at, confirmed_at,
  created_at, updated_at`

async function assertContact(userId: string, contactId: string): Promise<void> {
  const result = await pool.query('SELECT id, source FROM contacts WHERE id = $1 AND user_id = $2', [
    contactId,
    userId,
  ])
  if (result.rows.length === 0) throw new AppError(errorCodes.notFound, '联系人不存在', 404)
}

function validateScope(scope: MemoryScope, contactId: string | null): void {
  if (scope === 'self' && contactId) {
    throw new AppError(errorCodes.validation, '我的画像不能绑定联系人', 400)
  }
  if (scope !== 'self' && !contactId) {
    throw new AppError(errorCodes.validation, '联系人与关系记忆必须绑定联系人', 400)
  }
}

function validateCategory(value: string): MemoryCategory {
  if (!(MEMORY_CATEGORIES as readonly string[]).includes(value)) {
    throw new AppError(errorCodes.validation, '记忆类别不合法', 400)
  }
  return value as MemoryCategory
}

function validateStatus(value: string | undefined, fallback: MemoryStatus): MemoryStatus {
  if (!value) return fallback
  if (!(MEMORY_STATUSES as readonly string[]).includes(value)) {
    throw new AppError(errorCodes.validation, '记忆状态不合法', 400)
  }
  return value as MemoryStatus
}

function validateConfidence(value: string | undefined, fallback: MemoryConfidence): MemoryConfidence {
  if (!value) return fallback
  if (!(MEMORY_CONFIDENCES as readonly string[]).includes(value)) {
    throw new AppError(errorCodes.validation, '可信程度不合法', 400)
  }
  return value as MemoryConfidence
}

async function filterOwnedMessageIds(
  client: PoolClient | null,
  userId: string,
  contactId: string | null,
  ids: string[],
): Promise<string[]> {
  const unique = Array.from(new Set(ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id)))).slice(0, 200)
  if (unique.length === 0) return []
  const runner = client ?? pool
  // 联系人归属的消息：只接受该联系人会话下的消息；self 记忆允许来自同一联系人的证据。
  if (contactId) {
    const result = await runner.query(
      `SELECT m.id FROM messages m
       JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
       WHERE m.user_id = $1 AND c.contact_id = $2 AND m.id = ANY($3::uuid[])`,
      [userId, contactId, unique],
    )
    return result.rows.map((row) => String((row as { id: string }).id))
  }
  const result = await runner.query(
    'SELECT id FROM messages WHERE user_id = $1 AND id = ANY($2::uuid[])',
    [userId, unique],
  )
  return result.rows.map((row) => String((row as { id: string }).id))
}

interface ExistingMemory {
  id: string
  scope: MemoryScope
  contactId: string | null
  category: MemoryCategory
  content: string
  detail: string | null
  status: MemoryStatus
  confidence: MemoryConfidence
  origin: 'ai' | 'user' | 'import'
  dedupeKey: string
  evidence: string[]
}

async function loadExisting(
  client: PoolClient,
  userId: string,
  scope: MemoryScope,
  contactId: string | null,
): Promise<ExistingMemory[]> {
  const params: unknown[] = [userId, scope]
  let condition = ''
  if (contactId) {
    params.push(contactId)
    condition = `AND contact_id = $${params.length}`
  } else {
    condition = 'AND contact_id IS NULL'
  }
  const result = await client.query(
    `SELECT ${MEMORY_COLS} FROM memory_entries
     WHERE user_id = $1 AND scope = $2 ${condition}
     ORDER BY updated_at DESC LIMIT 500`,
    params,
  )
  return result.rows.map((raw) => {
    const row = raw as Record<string, unknown>
    return {
      id: String(row.id),
      scope: row.scope as MemoryScope,
      contactId: (row.contact_id as string | null) ?? null,
      category: row.category as MemoryCategory,
      content: decryptText(row.content as string | null) ?? '',
      detail: decryptText((row.detail as string | null) ?? null),
      status: row.status as MemoryStatus,
      confidence: row.confidence as MemoryConfidence,
      origin: row.origin as 'ai' | 'user' | 'import',
      dedupeKey: String(row.dedupe_key),
      evidence: parseEvidence(row.evidence_message_ids),
    }
  })
}

async function snapshotVersion(
  client: PoolClient,
  userId: string,
  memory: ExistingMemory,
  changedBy: 'ai' | 'user' | 'system',
  reason: string,
): Promise<void> {
  const versionResult = await client.query(
    'SELECT COALESCE(MAX(version), 0) AS version FROM memory_versions WHERE memory_id = $1',
    [memory.id],
  )
  const version = Number((versionResult.rows[0] as { version: number }).version ?? 0) + 1
  await client.query(
    `INSERT INTO memory_versions
       (user_id, memory_id, version, content, detail, category, status, confidence,
        origin, evidence_message_ids, changed_by, change_reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
    [
      userId,
      memory.id,
      version,
      encryptText(memory.content),
      encryptText(memory.detail),
      memory.category,
      memory.status,
      memory.confidence,
      memory.origin,
      JSON.stringify(memory.evidence),
      changedBy,
      reason,
    ],
  )
}

/** 根据条目重建画像摘要；画像只引用当前仍存在的记忆。 */
export async function rebuildProfile(
  userId: string,
  scope: MemoryScope,
  contactId: string | null,
): Promise<void> {
  const params: unknown[] = [userId, scope]
  let condition = 'AND contact_id IS NULL'
  if (contactId) {
    params.push(contactId)
    condition = `AND contact_id = $${params.length}`
  }
  const result = await pool.query(
    `SELECT ${MEMORY_COLS} FROM memory_entries
     WHERE user_id = $1 AND scope = $2 ${condition}
     ORDER BY
       CASE status WHEN 'confirmed' THEN 0 WHEN 'observed' THEN 1 WHEN 'inferred' THEN 2 ELSE 3 END,
       CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
       updated_at DESC
     LIMIT 120`,
    params,
  )
  const entries = result.rows.map((row) => rowToMemory(row as Record<string, unknown>))
  const groups = new Map<MemoryCategory, MemoryEntry[]>()
  for (const entry of entries) {
    const list = groups.get(entry.category) ?? []
    list.push(entry)
    groups.set(entry.category, list)
  }
  const sections = Array.from(groups.entries())
    .map(([category, list]) => ({
      category,
      label: memoryCategoryLabels[category],
      total: list.length,
      items: list.map((entry) => ({
        id: entry.id,
        content: entry.content,
        status: entry.status,
        confidence: entry.confidence,
        evidenceCount: entry.evidenceMessageIds.length,
        updatedAt: entry.updatedAt,
      })),
    }))
    .sort((a, b) => b.total - a.total)
  const confirmed = entries.filter((entry) => entry.status === 'confirmed').length
  const pending = entries.filter((entry) => entry.status === 'pending').length
  const profile = {
    scope,
    contactId,
    total: entries.length,
    confirmed,
    pending,
    headline:
      entries.length === 0
        ? '还没有长期记忆'
        : `${entries.length} 条长期记忆，其中 ${confirmed} 条已确认${pending > 0 ? `，${pending} 条待确认` : ''}`,
    sections,
    pendingItems: entries
      .filter((entry) => entry.status === 'pending')
      .slice(0, 10)
      .map((entry) => ({ id: entry.id, content: entry.content, category: entry.category })),
    updatedAt: new Date().toISOString(),
  }
  await pool.query(
    `INSERT INTO memory_profiles (user_id, scope, contact_id, profile, version, source)
     VALUES ($1,$2,$3,$4,1,'derived')
     ON CONFLICT (user_id, scope, COALESCE(contact_id, '00000000-0000-0000-0000-000000000000'::uuid))
     DO UPDATE SET profile = EXCLUDED.profile,
                   version = memory_profiles.version + 1,
                   source = 'derived',
                   updated_at = now()`,
    [userId, scope, contactId, encryptJson(profile)],
  )
}

export interface ListMemoryFilters {
  scope?: MemoryScope
  contactId?: string | null
  status?: MemoryStatus
  category?: MemoryCategory
  limit?: number
  offset?: number
}

export async function listMemories(
  userId: string,
  filters: ListMemoryFilters,
): Promise<{ items: MemoryEntry[]; total: number }> {
  const params: unknown[] = [userId]
  const conditions: string[] = ['user_id = $1']
  if (filters.scope) {
    params.push(filters.scope)
    conditions.push(`scope = $${params.length}`)
  }
  if (filters.contactId) {
    params.push(filters.contactId)
    conditions.push(`contact_id = $${params.length}`)
  } else if (filters.scope === 'self') {
    conditions.push('contact_id IS NULL')
  }
  if (filters.status) {
    params.push(filters.status)
    conditions.push(`status = $${params.length}`)
  }
  if (filters.category) {
    params.push(filters.category)
    conditions.push(`category = $${params.length}`)
  }
  const where = conditions.join(' AND ')
  const limit = Math.min(Math.max(filters.limit ?? 200, 1), 500)
  const offset = Math.max(filters.offset ?? 0, 0)
  const countResult = await pool.query(`SELECT COUNT(*)::int AS total FROM memory_entries WHERE ${where}`, params)
  const total = Number((countResult.rows[0] as { total: number }).total ?? 0)
  const result = await pool.query(
    `SELECT ${MEMORY_COLS} FROM memory_entries WHERE ${where}
     ORDER BY
       CASE status WHEN 'confirmed' THEN 0 WHEN 'observed' THEN 1 WHEN 'inferred' THEN 2 ELSE 3 END,
       updated_at DESC
     LIMIT ${limit} OFFSET ${offset}`,
    params,
  )
  return { items: result.rows.map((row) => rowToMemory(row as Record<string, unknown>)), total }
}

export async function getProfiles(
  userId: string,
  contactId: string | null,
): Promise<Array<{ scope: MemoryScope; profile: Record<string, unknown> | null; version: number }>> {
  const result = await pool.query(
    `SELECT scope, contact_id, profile, version FROM memory_profiles
     WHERE user_id = $1 AND (scope = 'self' OR contact_id = $2)`,
    [userId, contactId],
  )
  const map = new Map<string, { profile: Record<string, unknown> | null; version: number }>()
  for (const raw of result.rows) {
    const row = raw as Record<string, unknown>
    map.set(`${row.scope}:${row.contact_id ?? 'self'}`, {
      profile: decryptJson<Record<string, unknown>>(row.profile),
      version: Number(row.version ?? 1),
    })
  }
  const self = map.get('self:self')
  const contact = contactId ? map.get(`contact:${contactId}`) : undefined
  const relationship = contactId ? map.get(`relationship:${contactId}`) : undefined
  return [
    { scope: 'self' as const, profile: self?.profile ?? null, version: self?.version ?? 0 },
    { scope: 'contact' as const, profile: contact?.profile ?? null, version: contact?.version ?? 0 },
    {
      scope: 'relationship' as const,
      profile: relationship?.profile ?? null,
      version: relationship?.version ?? 0,
    },
  ]
}

export async function listTimeline(
  userId: string,
  contactId: string | null,
  limit = 120,
): Promise<MemoryEntry[]> {
  const params: unknown[] = [userId]
  let condition = ''
  if (contactId) {
    params.push(contactId)
    condition = `AND (contact_id = $${params.length} OR scope = 'self')`
  }
  const result = await pool.query(
    `SELECT ${MEMORY_COLS} FROM memory_entries
     WHERE user_id = $1 ${condition}
     ORDER BY updated_at DESC LIMIT ${Math.min(Math.max(limit, 1), 300)}`,
    params,
  )
  return result.rows.map((row) => rowToMemory(row as Record<string, unknown>))
}

export async function listVersions(userId: string, memoryId: string): Promise<Array<Record<string, unknown>>> {
  const result = await pool.query(
    `SELECT id, version, content, detail, category, status, confidence, origin,
            evidence_message_ids, changed_by, change_reason, created_at
     FROM memory_versions WHERE user_id = $1 AND memory_id = $2
     ORDER BY version DESC LIMIT 50`,
    [userId, memoryId],
  )
  return result.rows.map((raw) => {
    const row = raw as Record<string, unknown>
    return {
      id: row.id,
      version: Number(row.version ?? 0),
      content: decryptText(row.content as string | null) ?? '',
      detail: decryptText((row.detail as string | null) ?? null),
      category: row.category,
      status: row.status,
      confidence: row.confidence,
      origin: row.origin,
      evidenceMessageIds: parseEvidence(row.evidence_message_ids),
      changedBy: row.changed_by,
      changeReason: row.change_reason,
      createdAt: row.created_at,
    }
  })
}

export interface CreateMemoryInput {
  scope: MemoryScope
  contactId: string | null
  category: string
  content: string
  detail?: string | null
  status?: MemoryStatus
  confidence?: MemoryConfidence
  evidenceMessageIds?: string[]
}

export async function createMemory(userId: string, input: CreateMemoryInput): Promise<MemoryEntry> {
  validateScope(input.scope, input.contactId)
  if (input.contactId) await assertContact(userId, input.contactId)
  const category = validateCategory(input.category)
  const content = cleanText(input.content, 2000)
  if (!content) throw new AppError(errorCodes.validation, '记忆内容不能为空', 400)
  const status = validateStatus(input.status, 'confirmed')
  const confidence = validateConfidence(input.confidence, 'high')
  const evidence = await filterOwnedMessageIds(null, userId, input.contactId, input.evidenceMessageIds ?? [])
  const result = await pool.query(
    `INSERT INTO memory_entries
       (user_id, scope, contact_id, category, content, detail, status, confidence, origin,
        source_kind, source_id, evidence_message_ids, dedupe_key, observed_at, confirmed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'user','manual',$9,$10::jsonb,$11,now(),now())
     RETURNING ${MEMORY_COLS}`,
    [
      userId,
      input.scope,
      input.contactId,
      category,
      encryptText(content),
      encryptText(input.detail ? cleanText(input.detail, 4000) : null),
      status,
      confidence,
      'manual',
      JSON.stringify(evidence),
      dedupeKey(content),
    ],
  )
  await rebuildProfile(userId, input.scope, input.contactId)
  return rowToMemory(result.rows[0] as Record<string, unknown>)
}

export interface UpdateMemoryInput {
  category?: string
  content?: string
  detail?: string | null
  status?: MemoryStatus
  confidence?: MemoryConfidence
  evidenceMessageIds?: string[]
}

export async function updateMemory(
  userId: string,
  memoryId: string,
  input: UpdateMemoryInput,
  changedBy: 'ai' | 'user' = 'user',
): Promise<MemoryEntry> {
  const found = await pool.query(
    `SELECT ${MEMORY_COLS} FROM memory_entries WHERE id = $1 AND user_id = $2`,
    [memoryId, userId],
  )
  const raw = found.rows[0] as Record<string, unknown> | undefined
  if (!raw) throw new AppError(errorCodes.notFound, '记忆不存在', 404)
  const previous = {
    id: String(raw.id),
    scope: raw.scope as MemoryScope,
    contactId: (raw.contact_id as string | null) ?? null,
    category: raw.category as MemoryCategory,
    content: decryptText(raw.content as string | null) ?? '',
    detail: decryptText((raw.detail as string | null) ?? null),
    status: raw.status as MemoryStatus,
    confidence: raw.confidence as MemoryConfidence,
    origin: raw.origin as 'ai' | 'user' | 'import',
    dedupeKey: String(raw.dedupe_key),
    evidence: parseEvidence(raw.evidence_message_ids),
  }
  const content = input.content !== undefined ? cleanText(input.content, 2000) : previous.content
  if (!content) throw new AppError(errorCodes.validation, '记忆内容不能为空', 400)
  const category = input.category ? validateCategory(input.category) : previous.category
  const status = input.status ?? (changedBy === 'user' ? 'confirmed' : previous.status)
  const confidence =
    input.confidence ?? (changedBy === 'user' ? 'high' : previous.confidence)
  const evidence =
    input.evidenceMessageIds !== undefined
      ? await filterOwnedMessageIds(null, userId, previous.contactId, input.evidenceMessageIds)
      : previous.evidence
  const detail = input.detail !== undefined ? (input.detail ? cleanText(input.detail, 4000) : null) : previous.detail

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await snapshotVersion(client, userId, previous, changedBy, changedBy === 'user' ? '用户编辑' : '自动更新')
    await client.query(
      `UPDATE memory_entries
       SET category = $3,
           content = $4,
           detail = $5,
           status = $6,
           confidence = $7,
           origin = $8,
           evidence_message_ids = $9::jsonb,
           dedupe_key = $10,
           confirmed_at = CASE WHEN $6 = 'confirmed' THEN COALESCE(confirmed_at, now()) ELSE confirmed_at END,
           updated_at = now()
       WHERE id = $1 AND user_id = $2`,
      [
        memoryId,
        userId,
        category,
        encryptText(content),
        encryptText(detail),
        status,
        confidence,
        changedBy === 'user' ? 'user' : previous.origin,
        JSON.stringify(evidence),
        dedupeKey(content),
      ],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  await rebuildProfile(userId, previous.scope, previous.contactId)
  const updated = await pool.query(
    `SELECT ${MEMORY_COLS} FROM memory_entries WHERE id = $1 AND user_id = $2`,
    [memoryId, userId],
  )
  return rowToMemory(updated.rows[0] as Record<string, unknown>)
}

export async function confirmMemory(userId: string, memoryId: string): Promise<MemoryEntry> {
  return updateMemory(userId, memoryId, { status: 'confirmed' }, 'user')
}

export async function deleteMemory(userId: string, memoryId: string): Promise<void> {
  const found = await pool.query(
    'SELECT scope, contact_id, content FROM memory_entries WHERE id = $1 AND user_id = $2',
    [memoryId, userId],
  )
  const row = found.rows[0] as Record<string, unknown> | undefined
  if (!row) throw new AppError(errorCodes.notFound, '记忆不存在', 404)
  await pool.query('DELETE FROM memory_entries WHERE id = $1 AND user_id = $2', [memoryId, userId])
  await rebuildProfile(userId, row.scope as MemoryScope, (row.contact_id as string | null) ?? null)
  await recordAudit({
    userId,
    action: 'memory.delete',
    entity: 'memory_entry',
    entityId: memoryId,
    metadata: { scope: row.scope, hasContact: Boolean(row.contact_id) },
    ip: null,
  })
}

/**
 * 应用一批 AI 提取结果。
 *
 * - 同来源只应用一次（memory_update_runs 唯一约束）；
 * - 先精确去重，再用相似度合并同一件事；
 * - 用户确认/用户编辑的记忆不会被 AI 覆盖：差异较大时只生成「待确认」条目；
 * - 更新前写入版本历史；提交后重建画像并记录已覆盖消息。
 */
export async function applyMemoryUpdate(
  userId: string,
  input: ApplyUpdateInput,
): Promise<ApplyUpdateResult> {
  if (input.contactId) await assertContact(userId, input.contactId)
  if (!input.sourceKind.trim() || !input.sourceId.trim()) {
    throw new AppError(errorCodes.validation, '缺少记忆更新来源', 400)
  }
  if (input.candidates.length > 40) {
    throw new AppError(errorCodes.validation, '一次最多提交 40 条记忆', 400)
  }

  const result: ApplyUpdateResult = {
    duplicate: false,
    created: 0,
    updated: 0,
    skipped: 0,
    pending: 0,
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const run = await client.query(
      `INSERT INTO memory_update_runs (user_id, contact_id, source_kind, source_id, stats)
       VALUES ($1,$2,$3,$4,'{}'::jsonb)
       ON CONFLICT (user_id, source_kind, source_id) DO NOTHING
       RETURNING id`,
      [userId, input.contactId, input.sourceKind.trim(), input.sourceId.trim()],
    )
    if (run.rows.length === 0) {
      await client.query('ROLLBACK')
      return { ...result, duplicate: true }
    }

    const existingCache = new Map<string, ExistingMemory[]>()
    const touched = new Set<string>()
    const touchKey = (scope: MemoryScope, contactId: string | null) =>
      `${scope}:${contactId ?? 'self'}`

    for (const candidate of input.candidates) {
      const scope = candidate.scope
      if (!(MEMORY_SCOPES as readonly string[]).includes(scope)) {
        result.skipped += 1
        continue
      }
      try {
        // self 记忆不绑定联系人；从某位联系人的聊天中提取的自我信息仍写入「我的画像」。
        const targetContactId = scope === 'self' ? null : input.contactId
        validateScope(scope, targetContactId)
        const category = validateCategory(candidate.category)
        const content = cleanText(candidate.content, 2000)
        if (!content) {
          result.skipped += 1
          continue
        }
        // AI 只能提出观察/推断/待确认，不能自称已确认。
        const status = validateStatus(
          candidate.status && candidate.status !== 'confirmed' ? candidate.status : 'observed',
          'observed',
        )
        const confidence = validateConfidence(candidate.confidence, 'medium')
        const evidence = await filterOwnedMessageIds(
          client,
          userId,
          input.contactId,
          candidate.evidenceMessageIds ?? [],
        )
        const cacheKey = touchKey(scope, targetContactId)
        if (!existingCache.has(cacheKey)) {
          existingCache.set(cacheKey, await loadExisting(client, userId, scope, targetContactId))
        }
        const existing = existingCache.get(cacheKey) ?? []
        const key = dedupeKey(content)
        let match = existing.find((item) => item.dedupeKey === key && item.category === category)
        if (!match) {
          let best = 0
          for (const item of existing) {
            if (item.category !== category) continue
            const score = textSimilarity(item.content, content)
            if (score > best) {
              best = score
              match = score >= 0.72 ? item : undefined
            }
          }
          if (!match && best >= 0.5) {
            // 可能是同一件事的不同表述：保留为待确认，交给用户判断。
            const inserted = await client.query(
              `INSERT INTO memory_entries
                 (user_id, scope, contact_id, category, content, detail, status, confidence, origin,
                  source_kind, source_id, evidence_message_ids, dedupe_key)
               VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,'ai',$8,$9,$10::jsonb,$11)
               RETURNING ${MEMORY_COLS}`,
              [
                userId,
                scope,
                targetContactId,
                category,
                encryptText(content),
                encryptText(candidate.detail ? cleanText(candidate.detail, 4000) : null),
                confidence,
                input.sourceKind.trim(),
                input.sourceId.trim(),
                JSON.stringify(evidence),
                key,
              ],
            )
            existing.push({
              id: String((inserted.rows[0] as { id: string }).id),
              scope,
              contactId: targetContactId,
              category,
              content,
              detail: null,
              status: 'pending',
              confidence,
              origin: 'ai',
              dedupeKey: key,
              evidence,
            })
            result.pending += 1
            touched.add(cacheKey)
            continue
          }
        }

        if (!match) {
          const inserted = await client.query(
            `INSERT INTO memory_entries
               (user_id, scope, contact_id, category, content, detail, status, confidence, origin,
                source_kind, source_id, evidence_message_ids, dedupe_key)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ai',$9,$10,$11::jsonb,$12)
             RETURNING ${MEMORY_COLS}`,
            [
              userId,
              scope,
              targetContactId,
              category,
              encryptText(content),
              encryptText(candidate.detail ? cleanText(candidate.detail, 4000) : null),
              status,
              confidence,
              input.sourceKind.trim(),
              input.sourceId.trim(),
              JSON.stringify(evidence),
              key,
            ],
          )
          existing.push({
            id: String((inserted.rows[0] as { id: string }).id),
            scope,
            contactId: targetContactId,
            category,
            content,
            detail: null,
            status,
            confidence,
            origin: 'ai',
            dedupeKey: key,
            evidence,
          })
          result.created += 1
          touched.add(cacheKey)
          continue
        }

        const protectedMemory = match.origin === 'user' || match.status === 'confirmed'
        if (protectedMemory) {
          if (textSimilarity(match.content, content) >= 0.9) {
            // 已确认内容的高度重复信息：只补充证据，不修改正文。
            const merged = Array.from(new Set([...match.evidence, ...evidence])).slice(0, 200)
            await client.query(
              `UPDATE memory_entries SET evidence_message_ids = $3::jsonb, updated_at = now()
               WHERE id = $1 AND user_id = $2`,
              [match.id, userId, JSON.stringify(merged)],
            )
            match.evidence = merged
            result.skipped += 1
          } else {
            const inserted = await client.query(
              `INSERT INTO memory_entries
                 (user_id, scope, contact_id, category, content, detail, status, confidence, origin,
                  source_kind, source_id, evidence_message_ids, dedupe_key)
               VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,'ai',$8,$9,$10::jsonb,$11)
               RETURNING id`,
              [
                userId,
                scope,
                targetContactId,
                category,
                encryptText(content),
                encryptText(candidate.detail ? cleanText(candidate.detail, 4000) : null),
                confidence,
                input.sourceKind.trim(),
                input.sourceId.trim(),
                JSON.stringify(evidence),
                key,
              ],
            )
            existing.push({
              id: String((inserted.rows[0] as { id: string }).id),
              scope,
              contactId: targetContactId,
              category,
              content,
              detail: null,
              status: 'pending',
              confidence,
              origin: 'ai',
              dedupeKey: key,
              evidence,
            })
            result.pending += 1
            touched.add(cacheKey)
          }
          continue
        }

        await snapshotVersion(client, userId, match, 'ai', '自动更新')
        const mergedEvidence = Array.from(new Set([...match.evidence, ...evidence])).slice(0, 200)
        await client.query(
          `UPDATE memory_entries
           SET content = $3,
               detail = $4,
               status = $5,
               confidence = $6,
               source_kind = $7,
               source_id = $8,
               evidence_message_ids = $9::jsonb,
               dedupe_key = $10,
               updated_at = now()
           WHERE id = $1 AND user_id = $2`,
          [
            match.id,
            userId,
            encryptText(content),
            encryptText(candidate.detail ? cleanText(candidate.detail, 4000) : null),
            status,
            confidence,
            input.sourceKind.trim(),
            input.sourceId.trim(),
            JSON.stringify(mergedEvidence),
            key,
          ],
        )
        match.content = content
        match.status = status
        match.confidence = confidence
        match.dedupeKey = key
        match.evidence = mergedEvidence
        result.updated += 1
        touched.add(cacheKey)
      } catch (error) {
        if (!(error instanceof AppError)) throw error
        result.skipped += 1
      }
    }

    if (input.coveredMessageIds.length > 0 && input.contactId) {
      const owned = await filterOwnedMessageIds(client, userId, input.contactId, input.coveredMessageIds)
      if (owned.length > 0) {
        await client.query(
          `INSERT INTO memory_covered_messages (user_id, contact_id, message_id)
           SELECT $1, $2, value FROM unnest($3::uuid[]) AS value
           ON CONFLICT DO NOTHING`,
          [userId, input.contactId, owned],
        )
      }
    }

    await client.query(
      'UPDATE memory_update_runs SET stats = $2::jsonb WHERE user_id = $1 AND source_kind = $3 AND source_id = $4',
      [
        userId,
        JSON.stringify({ created: result.created, updated: result.updated, pending: result.pending }),
        input.sourceKind.trim(),
        input.sourceId.trim(),
      ],
    )
    await client.query('COMMIT')

    for (const key of touched) {
      const [scope, contactId] = key.split(':')
      await rebuildProfile(userId, scope as MemoryScope, contactId === 'self' ? null : (contactId ?? null))
    }
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export interface PendingMemoryMessage {
  id: string
  sender: string
  senderIsSelf: boolean
  text: string
  sentAt: string
}

/** 读取某联系人尚未用于记忆提取的消息；按时间正序，优先补最早的新消息。 */
export async function getPendingMessages(
  userId: string,
  contactId: string,
  limit = 60,
  maxChars = 12_000,
  messageIds?: string[],
): Promise<{ items: PendingMemoryMessage[]; remaining: number }> {
  await assertContact(userId, contactId)
  const capped = Math.min(Math.max(limit, 1), 200)
  const result = await pool.query(
    `SELECT m.id, m.sender_name, m.sender_is_self, m.content, m.sent_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
     WHERE m.user_id = $1 AND c.contact_id = $2
       AND ($4::uuid[] IS NULL OR m.id = ANY($4::uuid[]))
       AND m.content IS NOT NULL AND length(m.content) > 0
       AND NOT EXISTS (
         SELECT 1 FROM memory_covered_messages cm
         WHERE cm.user_id = $1 AND cm.contact_id = $2 AND cm.message_id = m.id
       )
     ORDER BY m.sent_at ASC
     LIMIT $3`,
    [userId, contactId, capped, messageIds ?? null],
  )
  const items: PendingMemoryMessage[] = []
  let used = 0
  for (const raw of result.rows) {
    const row = raw as Record<string, unknown>
    const text = decryptText(row.content as string | null) ?? ''
    if (!text) continue
    if (used + text.length > maxChars && items.length > 0) continue
    used += text.length
    items.push({
      id: String(row.id),
      sender: (row.sender_name as string | null) ?? (row.sender_is_self ? '我' : '对方'),
      senderIsSelf: Boolean(row.sender_is_self),
      text,
      sentAt: String(row.sent_at),
    })
  }
  const remainingResult = await pool.query(
    `SELECT COUNT(*)::int AS total FROM messages m
     JOIN conversations c ON c.id = m.conversation_id AND c.user_id = m.user_id
     WHERE m.user_id = $1 AND c.contact_id = $2
       AND ($3::uuid[] IS NULL OR m.id = ANY($3::uuid[]))
       AND m.content IS NOT NULL AND length(m.content) > 0
       AND NOT EXISTS (
         SELECT 1 FROM memory_covered_messages cm
         WHERE cm.user_id = $1 AND cm.contact_id = $2 AND cm.message_id = m.id
       )`,
    [userId, contactId, messageIds ?? null],
  )
  const remaining = Number((remainingResult.rows[0] as { total: number }).total ?? 0) - items.length
  return { items, remaining: Math.max(remaining, 0) }
}

export type MemoryContextKind = 'analysis' | 'advisor' | 'todos' | 'general'

const CONTEXT_MAX_CHARS: Record<MemoryContextKind, number> = {
  analysis: 1400,
  advisor: 1000,
  todos: 800,
  general: 1200,
}

/**
 * 构造当前任务可用的长期记忆上下文。
 * 只读取 self + 指定联系人，不包含其他联系人的任何记忆；不做跨平台匹配。
 */
export async function buildMemoryContext(
  userId: string,
  kind: MemoryContextKind,
  contactId: string | null,
  maxChars?: number,
): Promise<{ text: string; count: number; selfCount: number; contactCount: number }> {
  if (contactId) await assertContact(userId, contactId)
  const cap = Math.min(Math.max(maxChars ?? CONTEXT_MAX_CHARS[kind], 300), 2400)
  const params: unknown[] = [userId]
  let condition = "AND scope = 'self'"
  if (contactId) {
    params.push(contactId)
    condition = `AND (scope = 'self' OR contact_id = $${params.length})`
  }
  const result = await pool.query(
    `SELECT ${MEMORY_COLS} FROM memory_entries
     WHERE user_id = $1 ${condition} AND status IN ('confirmed','observed','pending')
     ORDER BY
       CASE status WHEN 'confirmed' THEN 0 WHEN 'observed' THEN 1 ELSE 2 END,
       CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
       updated_at DESC
     LIMIT 80`,
    params,
  )
  const entries = result.rows.map((row) => rowToMemory(row as Record<string, unknown>))
  const selfEntries = entries.filter((entry) => entry.scope === 'self')
  const contactEntries = entries.filter((entry) => entry.scope === 'contact')
  const relationshipEntries = entries.filter((entry) => entry.scope === 'relationship')
  const pending = entries.filter((entry) => entry.status === 'pending')
  const confirmed = entries.filter((entry) => entry.status === 'confirmed')
  const observed = entries.filter((entry) => entry.status === 'observed' && entry.confidence !== 'low')

  const lines: string[] = [
    '【长期记忆（只用于理解当前对话对象，不得当作人格诊断）】',
    `说明：以下是用户积累的长期观察，分为已确认、长期观察与待确认。待确认信息只能作为假设，不能当作事实；不要提及其他联系人。`,
  ]
  const addGroup = (title: string, list: MemoryEntry[]) => {
    if (list.length === 0) return
    lines.push(`${title}：`)
    for (const entry of list) {
      const flag = entry.status === 'pending' ? '待确认' : entry.status === 'confirmed' ? '已确认' : '长期观察'
      lines.push(`- [${flag}][${entry.categoryLabel}] ${clipText(entry.content, 220)}`)
    }
  }
  addGroup('我的稳定特征', selfEntries.filter((entry) => entry.status !== 'pending').slice(0, 4))
  addGroup('对方稳定特征', contactEntries.filter((entry) => entry.status !== 'pending').slice(0, 6))
  addGroup('关系模式与变化', relationshipEntries.filter((entry) => entry.status !== 'pending').slice(0, 6))
  addGroup('待确认（仅作假设）', pending.slice(0, 4))

  if (confirmed.length === 0 && observed.length === 0 && pending.length === 0) {
    return { text: '', count: 0, selfCount: 0, contactCount: 0 }
  }

  let text = lines.join('\n')
  if (text.length > cap) {
    // 优先保留已确认与长期观察，逐段收缩后再硬截断。
    text = `${text.slice(0, cap - 1)}…`
  }
  return {
    text,
    count: entries.length,
    selfCount: selfEntries.length,
    contactCount: contactEntries.length + relationshipEntries.length,
  }
}

function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

/** 用户手动“重新整理画像”：只根据当前条目重建，不调用模型。 */
export async function reprofile(
  userId: string,
  contactId: string | null,
): Promise<void> {
  if (contactId) await assertContact(userId, contactId)
  await rebuildProfile(userId, 'self', null)
  if (contactId) {
    await rebuildProfile(userId, 'contact', contactId)
    await rebuildProfile(userId, 'relationship', contactId)
  }
}
