import { readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

import type { PoolClient } from 'pg'

import { config } from '../config.js'
import { pool } from '../db/pool.js'
import { verifyQqAvatar } from './asset-token.js'
import { recordAudit } from './audit.js'
import { AppError, errorCodes } from './errors.js'
import { logger } from './logger.js'
import { clearMediaDir, removeMediaFile } from './media-store.js'
import { purgeWechatDecryptedCache } from './wechat-cache.js'

/**
 * 统一数据删除。
 *
 * 约束：
 * - 所有删除都在单事务内按外键依赖顺序执行，任一步失败整体回滚；
 * - 严格按 user_id + contact_id / conversation_id / report_id 删除，
 *   绝不按昵称、external_id 或跨平台相似度匹配；
 * - 聊天正文、报告正文只按 id 删除，不在删除流程中解密或重写；
 * - 文件清理在数据库提交后进行，失败写入 cleanup_tasks 供启动时重试，
 *   不影响已提交的数据库结果。
 */

const QQ_ASSET_URL =
  /^\/api\/v1\/qq-assets\/([1-9]\d{4,19})\/([a-f0-9]{32}-[a-f0-9]{16}\.(?:jpg|jpeg|png|gif|webp))$/
const QQ_AVATAR_URL = /^\/api\/v1\/qq-avatars\/([A-Za-z0-9_-]+)$/
const QQ_ASSET_FILE = /^[a-f0-9]{32}-[a-f0-9]{16}\.(?:jpg|jpeg|png|gif|webp)$/
const UIN_PATTERN = /^[1-9]\d{4,19}$/

/** 从旧地址或不透明令牌地址解析头像文件；无法确认时返回 null。 */
function qqAvatarRefFromUrl(url: string | null): { uin: string; file: string } | null {
  if (!url) return null
  const legacy = QQ_ASSET_URL.exec(url)
  if (legacy?.[1] && legacy[2]) return { uin: legacy[1], file: legacy[2] }
  const opaque = QQ_AVATAR_URL.exec(url)
  if (opaque?.[1]) return verifyQqAvatar(opaque[1])
  return null
}

const MAX_CLEANUP_ATTEMPTS = 3
const CLEANUP_BATCH_SIZE = 50

export interface FileCleanupResult {
  deleted: number
  pending: number
  skipped: number
}

export interface DeletionResult {
  deleted: Record<string, number>
  totalRecords: number
}

export interface ContactDeletionResult extends DeletionResult {
  fileCleanup: FileCleanupResult
}

function totalOf(deleted: Record<string, number>): number {
  return Object.values(deleted).reduce((sum, count) => sum + count, 0)
}

async function withTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let settled = false
  try {
    await client.query('BEGIN')
    const result = await run(client)
    await client.query('COMMIT')
    settled = true
    return result
  } catch (error) {
    if (!settled) await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

async function deleteAndCount(
  client: PoolClient,
  deleted: Record<string, number>,
  key: string,
  sql: string,
  params: unknown[],
): Promise<void> {
  const result = await client.query(sql, params)
  deleted[key] = result.rowCount ?? 0
}

/**
 * 媒体文件清理：先确认没有任何用户仍引用该 SHA-256，再删除本机文件。
 * 共享的去重文件被其他联系人引用时保持不动；删除失败写入可重试任务。
 */
async function cleanupOrphanMedia(
  shas: Array<string | null | undefined>,
  userId: string,
  result: FileCleanupResult,
): Promise<void> {
  const unique = [...new Set(shas.filter((sha): sha is string => typeof sha === 'string'))]
  if (unique.length === 0) return
  const referenced = await pool.query<{ sha256: string }>(
    `SELECT DISTINCT sha256 FROM message_media WHERE sha256 = ANY($1::text[])`,
    [unique],
  )
  const keep = new Set(referenced.rows.map((row) => row.sha256))
  for (const sha of unique) {
    if (keep.has(sha)) {
      result.skipped += 1
      continue
    }
    try {
      await removeMediaFile(sha)
      result.deleted += 1
    } catch {
      result.pending += 1
      await enqueueCleanupTask({ userId, kind: 'media_file', target: sha })
    }
  }
}

/**
 * 删除一份关系报告。
 *
 * 只删除该报告行；引用它的归档阶段清除 report_id 与派生 report_content，
 * 联系人、消息、其他报告保持不变。
 */
export async function deleteReport(
  userId: string,
  reportId: string,
  ip: string | null = null,
): Promise<DeletionResult> {
  const deleted: Record<string, number> = {}

  await withTransaction(async (client) => {
    const found = await client.query(
      'SELECT id FROM relationship_reports WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [reportId, userId],
    )
    if (found.rows.length === 0) {
      throw new AppError(errorCodes.notFound, '报告不存在', 404)
    }

    await deleteAndCount(
      client,
      deleted,
      'archive_stages',
      `UPDATE archive_stages
       SET report_id = NULL, report_content = NULL
       WHERE user_id = $1 AND report_id = $2`,
      [userId, reportId],
    )
    await deleteAndCount(
      client,
      deleted,
      'relationship_reports',
      'DELETE FROM relationship_reports WHERE id = $1 AND user_id = $2',
      [reportId, userId],
    )
  })

  await recordAudit({
    userId,
    action: 'report.delete',
    entity: 'relationship_report',
    entityId: reportId,
    metadata: { tables: deleted },
    ip,
  })

  return { deleted, totalRecords: totalOf(deleted) }
}

interface ScanTarget {
  contactId?: unknown
  conversationId?: unknown
}

function scanBatchScope(
  targets: unknown,
  contactId: string,
  conversationIds: Set<string>,
): { referencesContact: boolean; allOwned: boolean } {
  const list = Array.isArray(targets) ? (targets as ScanTarget[]) : []
  let referencesContact = false
  let allOwned = list.length > 0
  for (const target of list) {
    if (!target || typeof target !== 'object') {
      allOwned = false
      continue
    }
    const targetContact = target.contactId
    const targetConversation = target.conversationId
    const owned =
      targetContact === contactId ||
      (typeof targetConversation === 'string' && conversationIds.has(targetConversation))
    if (owned) referencesContact = true
    else allOwned = false
  }
  return { referencesContact, allOwned }
}

/**
 * 删除联系人及其全部关联业务数据。
 *
 * 数据库提交后再清理该联系人的 QQ 头像缓存；只按 UIN + 文件名定位，
 * 若同一头像被其他联系人引用或无法确认则跳过并计入待清理。
 */
export async function deleteContact(
  userId: string,
  contactId: string,
  ip: string | null = null,
): Promise<ContactDeletionResult> {
  const deleted: Record<string, number> = {}
  const mediaShas: string[] = []
  let avatarUrl: string | null = null
  let avatarShared = false

  await withTransaction(async (client) => {
    const contactResult = await client.query<{ avatar_url: string | null }>(
      `SELECT avatar_url FROM contacts
       WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [contactId, userId],
    )
    const contact = contactResult.rows[0]
    if (!contact) {
      throw new AppError(errorCodes.notFound, '联系人不存在', 404)
    }
    avatarUrl = contact.avatar_url

    if (avatarUrl) {
      const shared = await client.query(
        `SELECT 1 FROM contacts
         WHERE user_id = $1 AND avatar_url = $2 AND id <> $3 LIMIT 1`,
        [userId, avatarUrl, contactId],
      )
      avatarShared = shared.rows.length > 0
      // 不透明令牌每次签名都不同，URL 相等无法判断共享；按解析后的文件比较。
      const targetRef = qqAvatarRefFromUrl(avatarUrl)
      if (!avatarShared && targetRef) {
        const others = await client.query<{ avatar_url: string | null }>(
          `SELECT avatar_url FROM contacts
           WHERE user_id = $1 AND id <> $2 AND avatar_url IS NOT NULL`,
          [userId, contactId],
        )
        avatarShared = others.rows.some((row) => {
          const ref = qqAvatarRefFromUrl(row.avatar_url)
          return Boolean(ref && ref.uin === targetRef.uin && ref.file === targetRef.file)
        })
      }
    }

    const conversationRows = await client.query<{ id: string }>(
      'SELECT id FROM conversations WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    const conversationIds = conversationRows.rows.map((row) => row.id)
    const conversationSet = new Set(conversationIds)

    // 只删除目标全部属于该联系人的扫描批次；跨联系人的批次保留，
    // 避免连带删除其他联系人的候选。
    const batchRows = await client.query<{ id: string; targets: unknown }>(
      'SELECT id, targets FROM todo_scan_batches WHERE user_id = $1',
      [userId],
    )
    const ownedBatchIds: string[] = []
    for (const row of batchRows.rows) {
      const scope = scanBatchScope(row.targets, contactId, conversationSet)
      if (scope.referencesContact && scope.allOwned) ownedBatchIds.push(row.id)
    }

    await deleteAndCount(
      client,
      deleted,
      'style_covered_messages',
      `DELETE FROM style_covered_messages
       WHERE style_id IN (
         SELECT id FROM contact_styles WHERE user_id = $1 AND contact_id = $2
       )`,
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'archive_covered_messages',
      `DELETE FROM archive_covered_messages
       WHERE archive_id IN (
         SELECT id FROM relationship_archives WHERE user_id = $1 AND contact_id = $2
       )`,
      [userId, contactId],
    )

    await deleteAndCount(
      client,
      deleted,
      'todo_scan_candidates',
      `DELETE FROM todo_scan_candidates
       WHERE user_id = $1 AND (
         contact_id = $2
         OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
         OR (cardinality($4::uuid[]) > 0 AND scan_id = ANY($4::uuid[]))
       )`,
      [userId, contactId, conversationIds, ownedBatchIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'todos',
      `DELETE FROM todos
       WHERE user_id = $1 AND (
         contact_id = $2
         OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
       )`,
      [userId, contactId, conversationIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'todo_scan_batches',
      `DELETE FROM todo_scan_batches
       WHERE user_id = $1 AND cardinality($2::uuid[]) > 0 AND id = ANY($2::uuid[])`,
      [userId, ownedBatchIds],
    )

    await deleteAndCount(
      client,
      deleted,
      'contact_feedback',
      'DELETE FROM contact_feedback WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'advisor_consultations',
      'DELETE FROM advisor_consultations WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )

    await deleteAndCount(
      client,
      deleted,
      'persona_memories',
      `DELETE FROM persona_memories
       WHERE user_id = $1 AND persona_id IN (
         SELECT id FROM personas WHERE user_id = $1 AND contact_id = $2
       )`,
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'persona_messages',
      `DELETE FROM persona_messages
       WHERE user_id = $1 AND persona_id IN (
         SELECT id FROM personas WHERE user_id = $1 AND contact_id = $2
       )`,
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'personas',
      'DELETE FROM personas WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )

    await deleteAndCount(
      client,
      deleted,
      'contact_style_versions',
      `DELETE FROM contact_style_versions
       WHERE user_id = $1 AND style_id IN (
         SELECT id FROM contact_styles WHERE user_id = $1 AND contact_id = $2
       )`,
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'contact_styles',
      'DELETE FROM contact_styles WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )

    // 长期记忆：先删版本（引用条目），再删条目与画像；覆盖消息按联系人清理。
    await deleteAndCount(
      client,
      deleted,
      'memory_versions',
      `DELETE FROM memory_versions
       WHERE user_id = $1 AND memory_id IN (
         SELECT id FROM memory_entries WHERE user_id = $1 AND contact_id = $2
       )`,
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'memory_entries',
      'DELETE FROM memory_entries WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'memory_profiles',
      'DELETE FROM memory_profiles WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'memory_update_runs',
      'DELETE FROM memory_update_runs WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'memory_covered_messages',
      'DELETE FROM memory_covered_messages WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )

    await deleteAndCount(
      client,
      deleted,
      'archive_stages',
      'DELETE FROM archive_stages WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'relationship_archives',
      'DELETE FROM relationship_archives WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )

    await deleteAndCount(
      client,
      deleted,
      'contact_legacy_styles',
      'DELETE FROM contact_legacy_styles WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'legacy_import_records',
      'DELETE FROM legacy_import_records WHERE user_id = $1 AND target_contact_id = $2',
      [userId, contactId],
    )

    await deleteAndCount(
      client,
      deleted,
      'import_batches',
      `DELETE FROM import_batches
       WHERE user_id = $1 AND (
         contact_id = $2
         OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
       )`,
      [userId, contactId, conversationIds],
    )

    await deleteAndCount(
      client,
      deleted,
      'analysis_results',
      `DELETE FROM analysis_results
       WHERE call_id IN (
         SELECT id FROM analysis_call_usage
         WHERE user_id = $1 AND (
           contact_id = $2
           OR session_id IN (
             SELECT id FROM analysis_sessions
             WHERE user_id = $1 AND (
               contact_id = $2
               OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
               OR project_id IN (
                 SELECT id FROM analysis_projects WHERE user_id = $1 AND contact_id = $2
               )
             )
           )
         )
       ) OR session_id IN (
         SELECT id FROM analysis_sessions
         WHERE user_id = $1 AND (
           contact_id = $2
           OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
           OR project_id IN (
             SELECT id FROM analysis_projects WHERE user_id = $1 AND contact_id = $2
           )
         )
       )`,
      [userId, contactId, conversationIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_units',
      `DELETE FROM analysis_units
       WHERE session_id IN (
         SELECT id FROM analysis_sessions
         WHERE user_id = $1 AND (
           contact_id = $2
           OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
           OR project_id IN (
             SELECT id FROM analysis_projects WHERE user_id = $1 AND contact_id = $2
           )
         )
       )`,
      [userId, contactId, conversationIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_call_usage',
      `DELETE FROM analysis_call_usage
       WHERE user_id = $1 AND (
         contact_id = $2
         OR session_id IN (
           SELECT id FROM analysis_sessions
           WHERE user_id = $1 AND (
             contact_id = $2
             OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
             OR project_id IN (
               SELECT id FROM analysis_projects WHERE user_id = $1 AND contact_id = $2
             )
           )
         )
       )`,
      [userId, contactId, conversationIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_changes',
      `DELETE FROM analysis_changes
       WHERE user_id = $1 AND cardinality($2::uuid[]) > 0
         AND message_id IN (
           SELECT id FROM messages WHERE user_id = $1 AND conversation_id = ANY($2::uuid[])
         )`,
      [userId, conversationIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_sessions',
      `DELETE FROM analysis_sessions
       WHERE user_id = $1 AND (
         contact_id = $2
         OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
         OR project_id IN (
           SELECT id FROM analysis_projects WHERE user_id = $1 AND contact_id = $2
         )
       )`,
      [userId, contactId, conversationIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_projects',
      'DELETE FROM analysis_projects WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )

    await deleteAndCount(
      client,
      deleted,
      'relationship_reports',
      `DELETE FROM relationship_reports
       WHERE user_id = $1 AND (
         contact_id = $2
         OR (conversation_id IS NOT NULL AND conversation_id = ANY($3::uuid[]))
       )`,
      [userId, contactId, conversationIds],
    )

    // 聊天媒体：先收集 SHA-256，删除关联后再清理不再被任何联系人引用的文件。
    const mediaRows = await client.query<{ sha256: string; thumb_sha256: string | null }>(
      'SELECT sha256, thumb_sha256 FROM message_media WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    for (const row of mediaRows.rows) {
      mediaShas.push(row.sha256)
      if (row.thumb_sha256) mediaShas.push(row.thumb_sha256)
    }
    await deleteAndCount(
      client,
      deleted,
      'message_media',
      'DELETE FROM message_media WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'media_vision_cache',
      `DELETE FROM media_vision_cache c
       WHERE c.user_id = $1 AND cardinality($2::text[]) > 0
         AND c.sha256 = ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM message_media m WHERE m.user_id = $1 AND m.sha256 = c.sha256
         )`,
      [userId, mediaShas],
    )

    await deleteAndCount(
      client,
      deleted,
      'messages',
      `DELETE FROM messages
       WHERE user_id = $1 AND cardinality($2::uuid[]) > 0 AND conversation_id = ANY($2::uuid[])`,
      [userId, conversationIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'conversations',
      'DELETE FROM conversations WHERE user_id = $1 AND contact_id = $2',
      [userId, contactId],
    )
    await deleteAndCount(
      client,
      deleted,
      'contacts',
      'DELETE FROM contacts WHERE id = $1 AND user_id = $2',
      [contactId, userId],
    )
  })

  const fileCleanup: FileCleanupResult = { deleted: 0, pending: 0, skipped: 0 }
  await cleanupOrphanMedia(mediaShas, userId, fileCleanup)
  const avatarRef = qqAvatarRefFromUrl(avatarUrl)
  if (avatarRef) {
    if (avatarShared) {
      fileCleanup.skipped += 1
    } else {
      try {
        await removeQqAvatarFile(avatarRef.uin, avatarRef.file)
        fileCleanup.deleted += 1
      } catch {
        fileCleanup.pending += 1
        await enqueueCleanupTask({ userId, kind: 'qq_avatar', target: avatarRef.file })
      }
    }
  }

  await recordAudit({
    userId,
    action: 'contact.delete',
    entity: 'contact',
    entityId: contactId,
    metadata: { tables: deleted, files: fileCleanup },
    ip,
  })

  return { deleted, totalRecords: totalOf(deleted), fileCleanup }
}

/**
 * 删除一个会话及其消息。
 *
 * 同时清理仅依赖该会话的分析进度与待办证据候选；
 * 联系人、其他会话以及其他会话的报告不受影响。
 */
export async function deleteConversation(
  userId: string,
  conversationId: string,
  ip: string | null = null,
): Promise<DeletionResult> {
  const deleted: Record<string, number> = {}
  const mediaShas: string[] = []

  await withTransaction(async (client) => {
    const found = await client.query(
      'SELECT id FROM conversations WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [conversationId, userId],
    )
    if (found.rows.length === 0) {
      throw new AppError(errorCodes.notFound, '会话不存在', 404)
    }

    // 仅删除目标全部为该会话的扫描批次；联系人级或跨会话批次保留。
    const batchRows = await client.query<{ id: string; targets: unknown }>(
      'SELECT id, targets FROM todo_scan_batches WHERE user_id = $1',
      [userId],
    )
    const ownedBatchIds = batchRows.rows
      .filter((row) => {
        const targets = Array.isArray(row.targets) ? (row.targets as ScanTarget[]) : []
        return (
          targets.length > 0 &&
          targets.every(
            (target) =>
              target &&
              typeof target === 'object' &&
              target.conversationId === conversationId,
          )
        )
      })
      .map((row) => row.id)

    await deleteAndCount(
      client,
      deleted,
      'todo_scan_candidates',
      `DELETE FROM todo_scan_candidates
       WHERE user_id = $1 AND (
         conversation_id = $2
         OR (cardinality($3::uuid[]) > 0 AND scan_id = ANY($3::uuid[]))
       )`,
      [userId, conversationId, ownedBatchIds],
    )
    await deleteAndCount(
      client,
      deleted,
      'todo_scan_batches',
      `DELETE FROM todo_scan_batches
       WHERE user_id = $1 AND cardinality($2::uuid[]) > 0 AND id = ANY($2::uuid[])`,
      [userId, ownedBatchIds],
    )
    const mediaRows = await client.query<{ sha256: string; thumb_sha256: string | null }>(
      `SELECT mm.sha256, mm.thumb_sha256 FROM message_media mm
       JOIN messages m ON m.id = mm.message_id AND m.user_id = mm.user_id
       WHERE mm.user_id = $1 AND m.conversation_id = $2`,
      [userId, conversationId],
    )
    for (const row of mediaRows.rows) {
      mediaShas.push(row.sha256)
      if (row.thumb_sha256) mediaShas.push(row.thumb_sha256)
    }
    await deleteAndCount(
      client,
      deleted,
      'message_media',
      `DELETE FROM message_media mm
       USING messages m
       WHERE mm.message_id = m.id AND mm.user_id = $1 AND m.conversation_id = $2`,
      [userId, conversationId],
    )
    await deleteAndCount(
      client,
      deleted,
      'media_vision_cache',
      `DELETE FROM media_vision_cache c
       WHERE c.user_id = $1 AND cardinality($2::text[]) > 0
         AND c.sha256 = ANY($2::text[])
         AND NOT EXISTS (
           SELECT 1 FROM message_media m WHERE m.user_id = $1 AND m.sha256 = c.sha256
         )`,
      [userId, mediaShas],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_results',
      `DELETE FROM analysis_results
       WHERE session_id IN (
         SELECT id FROM analysis_sessions WHERE user_id = $1 AND conversation_id = $2
       ) OR call_id IN (
         SELECT id FROM analysis_call_usage
         WHERE user_id = $1 AND session_id IN (
           SELECT id FROM analysis_sessions WHERE user_id = $1 AND conversation_id = $2
         )
       )`,
      [userId, conversationId],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_units',
      `DELETE FROM analysis_units
       WHERE session_id IN (
         SELECT id FROM analysis_sessions WHERE user_id = $1 AND conversation_id = $2
       )`,
      [userId, conversationId],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_call_usage',
      `DELETE FROM analysis_call_usage
       WHERE user_id = $1 AND session_id IN (
         SELECT id FROM analysis_sessions WHERE user_id = $1 AND conversation_id = $2
       )`,
      [userId, conversationId],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_changes',
      `DELETE FROM analysis_changes
       WHERE user_id = $1 AND message_id IN (
         SELECT id FROM messages WHERE user_id = $1 AND conversation_id = $2
       )`,
      [userId, conversationId],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_sessions',
      'DELETE FROM analysis_sessions WHERE user_id = $1 AND conversation_id = $2',
      [userId, conversationId],
    )
    await deleteAndCount(
      client,
      deleted,
      'messages',
      'DELETE FROM messages WHERE user_id = $1 AND conversation_id = $2',
      [userId, conversationId],
    )
    await deleteAndCount(
      client,
      deleted,
      'conversations',
      'DELETE FROM conversations WHERE id = $1 AND user_id = $2',
      [conversationId, userId],
    )
  })

  const conversationFileCleanup: FileCleanupResult = { deleted: 0, pending: 0, skipped: 0 }
  await cleanupOrphanMedia(mediaShas, userId, conversationFileCleanup)
  if (conversationFileCleanup.deleted + conversationFileCleanup.pending > 0) {
    logger.info('conversation_media_cleanup', conversationFileCleanup)
  }

  await recordAudit({
    userId,
    action: 'conversation.delete',
    entity: 'conversation',
    entityId: conversationId,
    metadata: { tables: deleted, files: conversationFileCleanup },
    ip,
  })

  return { deleted, totalRecords: totalOf(deleted) }
}

/**
 * 删除当前用户的全部业务数据。
 *
 * 保留账号、登录会话、设备配对、非敏感设置（user_settings）、审计记录与
 * Credential Manager 中的 API Key；不返回任何路径或账号。
 */
export async function deleteAllUserData(
  userId: string,
  ip: string | null = null,
): Promise<DeletionResult> {
  const deleted: Record<string, number> = {}
  const avatarRefs = new Set<string>()

  await withTransaction(async (client) => {
    // 先收集头像文件引用，再删联系人；删除后无法再定位缓存文件。
    const avatarRows = await client.query<{ avatar_url: string | null }>(
      'SELECT avatar_url FROM contacts WHERE user_id = $1 AND avatar_url IS NOT NULL',
      [userId],
    )
    for (const row of avatarRows.rows) {
      const ref = qqAvatarRefFromUrl(row.avatar_url)
      if (ref) avatarRefs.add(`${ref.uin}/${ref.file}`)
    }

    await deleteAndCount(
      client,
      deleted,
      'style_covered_messages',
      `DELETE FROM style_covered_messages
       WHERE style_id IN (SELECT id FROM contact_styles WHERE user_id = $1)`,
      [userId],
    )
    await deleteAndCount(
      client,
      deleted,
      'archive_covered_messages',
      `DELETE FROM archive_covered_messages
       WHERE archive_id IN (SELECT id FROM relationship_archives WHERE user_id = $1)`,
      [userId],
    )

    await deleteAndCount(
      client,
      deleted,
      'analysis_results',
      `DELETE FROM analysis_results
       WHERE call_id IN (SELECT id FROM analysis_call_usage WHERE user_id = $1)
          OR session_id IN (SELECT id FROM analysis_sessions WHERE user_id = $1)`,
      [userId],
    )
    await deleteAndCount(
      client,
      deleted,
      'analysis_units',
      `DELETE FROM analysis_units
       WHERE session_id IN (SELECT id FROM analysis_sessions WHERE user_id = $1)`,
      [userId],
    )

    const ordered = [
      'todo_scan_candidates',
      'todos',
      'todo_scan_batches',
      'contact_feedback',
      'advisor_consultations',
      'contact_style_versions',
      'contact_styles',
      'archive_stages',
      'relationship_archives',
      'legacy_import_records',
      'contact_legacy_styles',
      'persona_memories',
      'persona_messages',
      'personas',
      'memory_versions',
      'memory_entries',
      'memory_profiles',
      'memory_update_runs',
      'memory_covered_messages',
      'message_media',
      'media_vision_cache',
      'analysis_call_usage',
      'analysis_changes',
      'analysis_sessions',
      'analysis_projects',
      'relationship_reports',
      'messages',
      'conversations',
      'contacts',
      'import_batches',
      'cleanup_tasks',
    ] as const

    for (const table of ordered) {
      await deleteAndCount(
        client,
        deleted,
        table,
        `DELETE FROM ${table} WHERE user_id = $1`,
        [userId],
      )
    }
  })

  // 数据库已提交后再清理缓存文件；任何失败都转成可重试任务，不影响删除结果。
  const fileCleanup: FileCleanupResult = { deleted: 0, pending: 0, skipped: 0 }
  for (const key of avatarRefs) {
    const [uin, file] = key.split('/')
    if (!uin || !file) continue
    try {
      await removeQqAvatarFile(uin, file)
      fileCleanup.deleted += 1
    } catch {
      fileCleanup.pending += 1
      await enqueueCleanupTask({ userId, kind: 'qq_avatar', target: file })
    }
  }
  try {
    await purgeWechatDecryptedCache()
  } catch {
    fileCleanup.pending += 1
    await enqueueCleanupTask({ userId, kind: 'wechat_cache', target: 'all' })
  }
  // 媒体文件全部属于当前用户：删除账号数据时直接清空内容寻址目录。
  try {
    const removed = await clearMediaDir()
    fileCleanup.deleted += removed
  } catch {
    fileCleanup.pending += 1
    await enqueueCleanupTask({ userId, kind: 'media_file', target: 'all' })
  }
  if (fileCleanup.deleted + fileCleanup.pending > 0) {
    logger.info('data_delete_cache_cleanup', fileCleanup)
  }

  await recordAudit({
    userId,
    action: 'data.delete_all',
    entity: 'user',
    entityId: userId,
    metadata: { tables: Object.keys(deleted).length, files: fileCleanup },
    ip,
  })

  return { deleted, totalRecords: totalOf(deleted) }
}

/* -------------------------------------------------------------------------- */
/* 文件清理与重试任务                                                          */
/* -------------------------------------------------------------------------- */

export interface CleanupTaskInput {
  userId: string
  kind: 'qq_avatar' | 'wechat_cache' | 'media_file'
  /** 只保存文件名或媒体 SHA-256；微信缓存任务固定为 all，不保存账号或绝对路径。 */
  target: string
  error?: string | null
}

/** 文件清理失败时写入任务；失败只记录服务端警告，不影响已提交的数据库结果。 */
export async function enqueueCleanupTask(input: CleanupTaskInput): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO cleanup_tasks (user_id, kind, target, last_error)
       VALUES ($1, $2, $3, $4)`,
      [input.userId, input.kind, input.target, input.error ?? null],
    )
  } catch {
    logger.warn('cleanup_task_enqueue_failed', { kind: input.kind })
  }
}

async function removeQqAvatarFile(uin: string, file: string): Promise<void> {
  if (!UIN_PATTERN.test(uin) || !QQ_ASSET_FILE.test(file)) {
    throw new Error('invalid avatar path')
  }
  const root = path.resolve(config.qqAvatarDir)
  const target = path.resolve(root, uin, file)
  if (!target.startsWith(`${root}${path.sep}`)) {
    throw new Error('avatar path escaped root')
  }
  try {
    await unlink(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

/** 仅凭文件名在 qq-avatars 各 UIN 目录中定位；多个匹配时保持未删除。 */
async function removeQqAvatarByFileName(file: string): Promise<void> {
  if (!QQ_ASSET_FILE.test(file)) throw new Error('invalid avatar file name')
  const root = path.resolve(config.qqAvatarDir)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }

  const matches: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !UIN_PATTERN.test(entry.name)) continue
    const candidate = path.join(root, entry.name, file)
    try {
      const info = await stat(candidate)
      if (info.isFile() && info.size > 0) matches.push(candidate)
    } catch {
      // 文件不存在则继续检查其它账号目录。
    }
  }

  if (matches.length === 0) return
  if (matches.length > 1) throw new Error('ambiguous avatar file')
  await unlink(matches[0] as string)
}

async function executeCleanupTask(kind: string, target: string): Promise<void> {
  if (kind === 'qq_avatar') {
    await removeQqAvatarByFileName(target)
    return
  }
  if (kind === 'wechat_cache') {
    await purgeWechatDecryptedCache()
    return
  }
  if (kind === 'media_file') {
    if (target === 'all') {
      // 「删除全部数据」时清空目录失败留下的重试任务。
      // 只有在媒体表里已经没有记录时才清空目录，避免误删用户之后新导入的图片。
      const existing = await pool.query('SELECT 1 FROM message_media LIMIT 1')
      if (existing.rows.length > 0) return
      await clearMediaDir()
      return
    }
    if (!/^[a-f0-9]{64}$/.test(target)) throw new Error('invalid media sha')
    // 清理前再次确认没有任何媒体引用，避免误删共享的去重文件。
    const referenced = await pool.query(
      'SELECT 1 FROM message_media WHERE sha256 = $1 LIMIT 1',
      [target],
    )
    if (referenced.rows.length > 0) return
    await removeMediaFile(target)
    return
  }
  throw new Error('unknown cleanup task')
}

export interface CleanupRunResult {
  processed: number
  removed: number
  failed: number
}

/** 启动时执行一次待处理清理任务；达到最大尝试次数的任务保留但不再处理。 */
export async function runPendingCleanupTasks(
  limit: number = CLEANUP_BATCH_SIZE,
): Promise<CleanupRunResult> {
  const result = await pool.query<{ id: string; kind: string; target: string }>(
    `SELECT id, kind, target FROM cleanup_tasks
     WHERE attempts < $1
     ORDER BY created_at ASC
     LIMIT $2`,
    [MAX_CLEANUP_ATTEMPTS, limit],
  )

  let removed = 0
  let failed = 0
  for (const row of result.rows) {
    try {
      await executeCleanupTask(row.kind, row.target)
      await pool.query('DELETE FROM cleanup_tasks WHERE id = $1', [row.id])
      removed += 1
    } catch (error) {
      await pool
        .query(
          `UPDATE cleanup_tasks
           SET attempts = attempts + 1, last_error = $2, updated_at = now()
           WHERE id = $1`,
          [row.id, 'delete_failed'],
        )
        .catch(() => undefined)
      failed += 1
    }
  }

  return { processed: result.rows.length, removed, failed }
}
