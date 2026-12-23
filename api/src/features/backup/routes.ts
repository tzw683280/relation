import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

import { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'

import { config } from '../../config.js'
import { localDatabase, pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { recordAudit, requestIp } from '../../lib/audit.js'
import { deleteAllUserData } from '../../lib/data-deletion.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { logger } from '../../lib/logger.js'
import { readMediaFile, writeMediaFile } from '../../lib/media-store.js'
import {
  decryptJson,
  decryptText,
  encryptJson,
  encryptText,
} from '../../lib/data-crypto.js'
import { protectSnapshot } from './protect-snapshot.js'

/**
 * 账号云端数据导出与恢复。
 *
 * - 导出覆盖当前用户的全部业务数据（含解密后的聊天正文），但不包含任何 API Key；
 *   API Key 只存在于本机 Windows 凭据管理器 / 本地引擎，从不进入云端数据库。
 * - 恢复只允许恢复到导出时的同一账号，使用事务合并写入：同 ID 记录以备份为准，
 *   不会清空现有数据；失败整体回滚，不产生半完成状态。
 */

/** 按外键依赖排序；导入必须按此顺序执行。 */
const USER_TABLES = [
  'contacts',
  'conversations',
  'messages',
  'message_media',
  'analysis_projects',
  'relationship_reports',
  'analysis_sessions',
  'relationship_archives',
  'archive_stages',
  'personas',
  'persona_messages',
  'persona_memories',
  'memory_entries',
  'memory_versions',
  'memory_profiles',
  'memory_update_runs',
  'media_vision_cache',
  'contact_styles',
  'contact_style_versions',
  'legacy_import_records',
  'contact_legacy_styles',
  'advisor_consultations',
  'contact_feedback',
  'todo_scan_batches',
  'todos',
  'todo_scan_candidates',
  'import_batches',
] as const

const MAX_ROWS_PER_TABLE = 200_000
const MAX_TOTAL_ROWS = 400_000
/** 本地模式下恢复前快照的保留数量；只保留最近几次，避免长期累积占满磁盘。 */
const MAX_RESTORE_SNAPSHOTS = 5

const FORBIDDEN_SETTING_KEY = /(api[_-]?key|apikey|secret|password|passwd|token|credential|authorization)/i

/** 恢复旧备份时剔除任何疑似凭据字段；备份本身也不应包含它们。 */
function stripCredentialKeys(value: unknown, depth = 0): unknown {
  if (depth > 6 || !value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => stripCredentialKeys(item, depth + 1))
  const result: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_SETTING_KEY.test(key)) continue
    result[key] = stripCredentialKeys(child, depth + 1)
  }
  return result
}

/** 只保留最近的若干恢复前快照；删除失败不影响本次恢复。 */
async function pruneSnapshots(directory: string, keep: number): Promise<void> {
  const names = (await readdir(directory))
    .filter((name) => /^pre-restore-.*\.tgz\.dpapi$/.test(name))
    .sort()
  const stale = names.slice(0, Math.max(0, names.length - keep))
  await Promise.all(stale.map((name) => unlink(path.join(directory, name)).catch(() => undefined)))
}

const restoreSchema = z.object({
  schemaVersion: z.number().int().positive().max(100),
  accountId: z.string().uuid(),
  /**
   * 本地模式专用：允许把旧云端账号的备份导入本机数据空间。
   * 必须由用户在界面明确确认；云端模式忽略此字段并继续拒绝跨账号恢复。
   */
  allowAccountRebind: z.boolean().optional(),
  tables: z.record(
    z.string(),
    z.array(z.record(z.string(), z.unknown())).max(MAX_ROWS_PER_TABLE),
  ),
})

const columnCache = new Map<string, string[]>()

async function columnsFor(table: string): Promise<string[]> {
  const cached = columnCache.get(table)
  if (cached) return cached
  const result = await pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  )
  const columns = result.rows.map((row) => row.column_name)
  if (columns.length === 0) throw new Error(`未知数据表：${table}`)
  columnCache.set(table, columns)
  return columns
}

function withoutUserId(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row }
  delete copy.user_id
  return copy
}

/**
 * encryptJson 返回可直接作为 SQL jsonb 参数的文本（密文为 `"enc:..."`）。
 * jsonb_populate_recordset 外层会再执行一次 JSON.stringify，因此这里解开一层，
 * 避免双重编码导致 decryptJson 无法识别密文前缀。
 */
function encryptJsonForRecordSet(value: unknown): unknown {
  if (value === null || value === undefined) return value
  const encoded = encryptJson(value)
  if (encoded === null) return null
  return JSON.parse(encoded) as unknown
}

async function ownedIds(
  client: PoolClient,
  table:
    | 'relationship_archives'
    | 'messages'
    | 'archive_stages'
    | 'contact_styles'
    | 'contacts'
    | 'analysis_sessions'
    | 'analysis_call_usage',
  userId: string,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const result = await client.query<{ id: string }>(
    `SELECT id FROM ${table} WHERE user_id = $1 AND id = ANY($2::uuid[])`,
    [userId, ids],
  )
  return new Set(result.rows.map((row) => row.id))
}

export const backupRoutes = new Hono<AppEnv>()

backupRoutes.use('*', requireAuth)

/** 导出当前账号的全部业务数据（明文 JSON，由前端用独立密码加密后下载）。 */
async function readBackupTables(client: PoolClient, userId: string) {
  const tables: Record<string, Array<Record<string, unknown>>> = {}

  for (const table of USER_TABLES) {
    const result = await client.query(`SELECT * FROM ${table} WHERE user_id = $1`, [userId])
    tables[table] = (result.rows as Array<Record<string, unknown>>).map(withoutUserId)
  }

  const covered = await client.query(
    `SELECT acm.archive_id, acm.message_id, acm.stage_id, acm.covered_at, acm.status
     FROM archive_covered_messages acm
     JOIN relationship_archives a ON a.id = acm.archive_id
     WHERE a.user_id = $1`,
    [userId],
  )
  tables.archive_covered_messages = covered.rows as Array<Record<string, unknown>>

  const styleCovered = await client.query(
    `SELECT scm.style_id, scm.message_id, scm.covered_at
     FROM style_covered_messages scm
     JOIN contact_styles s ON s.id = scm.style_id
     WHERE s.user_id = $1`,
    [userId],
  )
  tables.style_covered_messages = styleCovered.rows as Array<Record<string, unknown>>

  const memoryCovered = await client.query(
    `SELECT mcm.contact_id, mcm.message_id, mcm.covered_at
     FROM memory_covered_messages mcm
     WHERE mcm.user_id = $1`,
    [userId],
  )
  tables.memory_covered_messages = memoryCovered.rows as Array<Record<string, unknown>>

  const callUsage = await client.query(
    'SELECT * FROM analysis_call_usage WHERE user_id = $1',
    [userId],
  )
  tables.analysis_call_usage = (callUsage.rows as Array<Record<string, unknown>>).map(withoutUserId)

  const analysisResults = await client.query(
    `SELECT r.call_id, r.session_id, r.result
     FROM analysis_results r
     JOIN analysis_call_usage a ON a.id = r.call_id
     WHERE a.user_id = $1`,
    [userId],
  )
  tables.analysis_results = (analysisResults.rows as Array<Record<string, unknown>>).map((row) => ({
    ...row,
    result: row.result !== null && row.result !== undefined ? decryptJson(row.result) : row.result,
  }))

  const analysisUnits = await client.query(
    `SELECT u.session_id, u.first_id, u.depends_on, u.ids, u.invalid
     FROM analysis_units u
     JOIN analysis_sessions s ON s.id = u.session_id
     WHERE s.user_id = $1`,
    [userId],
  )
  tables.analysis_units = analysisUnits.rows as Array<Record<string, unknown>>

  const analysisChanges = await client.query(
    `SELECT message_id, changed_at
     FROM analysis_changes
     WHERE user_id = $1`,
    [userId],
  )
  tables.analysis_changes = analysisChanges.rows as Array<Record<string, unknown>>

  // user_settings 没有 id 列，单独作为一行设置导出；其中不含任何凭据。
  const settingsResult = await client.query<{ settings: unknown; updated_at: unknown }>(
    'SELECT settings, updated_at FROM user_settings WHERE user_id = $1',
    [userId],
  )
  tables.user_settings = settingsResult.rows.map((row) => ({
    settings: stripCredentialKeys(row.settings ?? {}),
    updated_at: row.updated_at,
  }))

  // 导出前解密应用层加密字段：备份文件由前端用用户密码加密，跨设备恢复不依赖本机密钥。
  for (const row of tables.messages ?? []) {
    row.content = decryptText(row.content as string | null)
  }
  for (const row of tables.relationship_reports ?? []) {
    row.content = decryptJson(row.content)
  }
  for (const row of tables.archive_stages ?? []) {
    row.report_content = decryptJson(row.report_content)
  }
  for (const row of tables.analysis_sessions ?? []) {
    if (row.messages !== null && row.messages !== undefined) row.messages = decryptJson(row.messages)
    if (row.memory !== null && row.memory !== undefined) row.memory = decryptJson(row.memory)
    if (row.report_draft !== null && row.report_draft !== undefined) {
      row.report_draft = decryptJson(row.report_draft)
    }
    if (row.requests !== null && row.requests !== undefined) row.requests = decryptJson(row.requests)
    if (row.last_error !== null && row.last_error !== undefined) {
      row.last_error = decryptJson(row.last_error)
    }
    if (row.focus !== null && row.focus !== undefined) row.focus = decryptJson(row.focus)
  }
  for (const row of tables.advisor_consultations ?? []) {
    for (const key of ['title', 'problem', 'other_message', 'intent']) {
      row[key] = decryptText(row[key] as string | null)
    }
    if (row.messages !== null && row.messages !== undefined) row.messages = decryptJson(row.messages)
  }
  for (const table of ['todos', 'todo_scan_candidates'] as const) {
    for (const row of tables[table] ?? []) {
      for (const key of ['title', 'description', 'note']) {
        if (row[key] !== null && row[key] !== undefined) {
          row[key] = decryptText(row[key] as string | null)
        }
      }
    }
  }
  for (const table of ['contact_styles', 'contact_style_versions', 'contact_legacy_styles'] as const) {
    for (const row of tables[table] ?? []) {
      if (row.profile !== null && row.profile !== undefined) row.profile = decryptJson(row.profile)
    }
  }
  for (const table of ['memory_entries', 'memory_versions'] as const) {
    for (const row of tables[table] ?? []) {
      for (const key of ['content', 'detail']) {
        if (row[key] !== null && row[key] !== undefined) {
          row[key] = decryptText(row[key] as string | null)
        }
      }
    }
  }
  for (const row of tables.memory_profiles ?? []) {
    if (row.profile !== null && row.profile !== undefined) row.profile = decryptJson(row.profile)
  }
  for (const row of tables.media_vision_cache ?? []) {
    row.summary = decryptText(row.summary as string | null)
  }
  return tables
}

backupRoutes.get('/export', async (c) => {
  const userId = userIdOf(c)
  const client = await pool.connect()
  let tables: Awaited<ReturnType<typeof readBackupTables>>
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    tables = await readBackupTables(client, userId)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  c.header('Cache-Control', 'no-store')

  // 媒体二进制按用户选择打包：默认只备份元数据与识别缓存，避免体积失控。
  if (c.req.query('includeMedia') === '1') {
    const shas = [
      ...new Set(
        (tables.message_media ?? [])
          .map((row) => (typeof row.sha256 === 'string' ? row.sha256 : null))
          .filter((sha): sha is string => Boolean(sha)),
      ),
    ]
    const files: Array<Record<string, unknown>> = []
    let totalBytes = 0
    const limit = 256 * 1024 * 1024
    for (const sha of shas) {
      const file = await readMediaFile(sha)
      if (!file) continue
      if (totalBytes + file.data.byteLength > limit) {
        files.push({ sha256: sha, skipped: true, reason: '备份媒体总量超过 256 MiB 上限' })
        continue
      }
      totalBytes += file.data.byteLength
      files.push({
        sha256: sha,
        mime: file.mime,
        byteSize: file.data.byteLength,
        data: file.data.toString('base64'),
      })
    }
    tables.media_files = files
  }

  const totalExportRows = Object.values(tables).reduce((sum, rows) => sum + rows.length, 0)
  await recordAudit({
    userId,
    action: 'backup.export',
    entity: 'user',
    entityId: userId,
    metadata: { totalRecords: totalExportRows, tables: Object.keys(tables).length },
    ip: requestIp(c),
  })

  return c.json(
    ok({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      accountId: userId,
      tables,
    }),
  )
})
backupRoutes.post('/restore', async (c) => {
  const userId = userIdOf(c)
  const body = restoreSchema.parse(await c.req.json())
  if (body.accountId !== userId) {
    const canRebind = config.localMode && body.allowAccountRebind === true
    if (!canRebind) {
      throw new AppError(
        errorCodes.forbidden,
        '该备份属于其他账号，不能恢复到当前账号',
        403,
      )
    }
    logger.info('backup_account_rebind', { from: body.accountId, to: userId })
  }

  let totalRows = 0
  for (const rows of Object.values(body.tables)) totalRows += rows.length
  if (totalRows > MAX_TOTAL_ROWS) {
    throw new AppError(errorCodes.validation, '备份记录数超出单次恢复上限', 413)
  }

  // 本地模式：恢复前创建数据目录一致快照，避免误操作覆盖现有数据后无法回退。
  // 快照放在数据库目录之外（%LOCALAPPDATA%\Relation\backups），
  // 避免 dumpDataDir 把历史快照再次打包导致体积递归膨胀；不包含 API Key。
  let snapshotPath: string | null = null
  const restored: Record<string, number> = {}

  // 媒体二进制先做 SHA-256 校验并暂存，等保护快照成功且数据库事务提交后再落盘，
  // 避免篡改内容污染内容寻址存储或事务回滚留下孤儿文件。
  const pendingMedia: Array<{ sha: string; buffer: Buffer; mime: string }> = []
  let skippedMedia = 0
  const mediaFiles = body.tables.media_files ?? []
  if (mediaFiles.length > 0) {
    for (const entry of mediaFiles.slice(0, 20_000)) {
      const sha = entry.sha256
      const data = entry.data
      if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha)) {
        skippedMedia += 1
        continue
      }
      if (typeof data !== 'string' || data.length > 40 * 1024 * 1024) {
        skippedMedia += 1
        continue
      }
      const buffer = Buffer.from(data, 'base64')
      if (buffer.byteLength === 0) {
        skippedMedia += 1
        continue
      }
      const actualSha = createHash('sha256').update(buffer).digest('hex')
      if (actualSha !== sha) {
        skippedMedia += 1
        logger.warn('backup_media_hash_mismatch')
        continue
      }
      pendingMedia.push({
        sha,
        buffer,
        mime: typeof entry.mime === 'string' ? entry.mime : 'application/octet-stream',
      })
    }
  }

  const client = await pool.connect()
  let settled = false
  try {
    await client.query('BEGIN')

    if (localDatabase) {
      const backupDir = path.join(path.dirname(config.dataDir), 'backups')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      snapshotPath = path.join(backupDir, `pre-restore-${stamp}-${randomUUID()}.tgz.dpapi`)
      const temporaryPath = `${snapshotPath}.part`
      try {
        await mkdir(backupDir, { recursive: true })
        await protectSnapshot(await localDatabase.dump(), temporaryPath)
        await rename(temporaryPath, snapshotPath)
      } catch {
        await unlink(temporaryPath).catch(() => undefined)
        logger.warn('pre_restore_snapshot_failed')
        throw new AppError(errorCodes.internal, '无法创建加密保护快照，已取消恢复，现有数据未修改', 500)
      }
      await pruneSnapshots(backupDir, MAX_RESTORE_SNAPSHOTS).catch(() => undefined)
    }

    for (const table of USER_TABLES) {
      const rows = body.tables[table]
      if (!rows || rows.length === 0) continue
      const columns = await columnsFor(table)
      const allowed = new Set(columns)
      const cleaned = rows.map((row) => {
        const next: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(row)) {
          if (allowed.has(key)) next[key] = value
        }
        if (typeof next.id !== 'string' || !z.string().uuid().safeParse(next.id).success) {
          throw new AppError(errorCodes.validation, `备份表 ${table} 存在无效主键`)
        }
        next.user_id = userId
        // 恢复时用本机数据密钥重新加密敏感字段；备份文件本身是明文 JSON（由前端加密）。
        if (table === 'messages') {
          next.content = encryptText(next.content as string | null)
        } else if (table === 'relationship_reports') {
          next.content = encryptJsonForRecordSet(next.content)
        } else if (table === 'archive_stages') {
          next.report_content = encryptJsonForRecordSet(next.report_content)
        } else if (table === 'analysis_sessions') {
          for (const key of ['messages', 'memory', 'report_draft', 'requests', 'last_error', 'focus']) {
            if (Object.prototype.hasOwnProperty.call(next, key)) {
              next[key] =
                next[key] === null || next[key] === undefined
                  ? next[key]
                  : encryptJsonForRecordSet(next[key])
            }
          }
        } else if (table === 'advisor_consultations') {
          for (const key of ['title', 'problem', 'other_message', 'intent']) {
            if (Object.prototype.hasOwnProperty.call(next, key)) {
              next[key] = encryptText(next[key] as string | null)
            }
          }
          if (next.messages !== null && next.messages !== undefined) {
            next.messages = encryptJsonForRecordSet(next.messages)
          }
        } else if (table === 'todos' || table === 'todo_scan_candidates') {
          for (const key of ['title', 'description', 'note']) {
            if (Object.prototype.hasOwnProperty.call(next, key)) {
              next[key] = encryptText(next[key] as string | null)
            }
          }
        } else if (
          table === 'contact_styles' ||
          table === 'contact_style_versions' ||
          table === 'contact_legacy_styles'
        ) {
          if (next.profile !== null && next.profile !== undefined) {
            next.profile = encryptJsonForRecordSet(next.profile)
          }
        } else if (table === 'memory_entries' || table === 'memory_versions') {
          for (const key of ['content', 'detail']) {
            if (Object.prototype.hasOwnProperty.call(next, key)) {
              next[key] = encryptText(next[key] as string | null)
            }
          }
        } else if (table === 'memory_profiles') {
          if (next.profile !== null && next.profile !== undefined) {
            next.profile = encryptJsonForRecordSet(next.profile)
          }
        } else if (table === 'media_vision_cache') {
          next.summary = encryptText(next.summary as string | null)
        }
        return next
      })
      const updateColumns = columns.filter((column) => column !== 'id' && column !== 'user_id')
      const updateSet = updateColumns
        .map((column) => `${quoteIdent(column)} = EXCLUDED.${quoteIdent(column)}`)
        .join(', ')
      // 媒体表有业务唯一键（sha / 消息 + sha），先按唯一键清掉旧行再写入，
      // 避免同一图片在不同设备上有不同 id 时触发唯一约束冲突。
      if (table === 'message_media') {
        const messageIds = [...new Set(cleaned.map((row) => row.message_id).filter(isString))]
        const shas = [...new Set(cleaned.map((row) => row.sha256).filter(isString))]
        if (messageIds.length > 0 && shas.length > 0) {
          await client.query(
            `DELETE FROM message_media
             WHERE user_id = $1 AND message_id = ANY($2::uuid[]) AND sha256 = ANY($3::text[])`,
            [userId, messageIds, shas],
          )
        }
      } else if (table === 'media_vision_cache') {
        const shas = [...new Set(cleaned.map((row) => row.sha256).filter(isString))]
        if (shas.length > 0) {
          await client.query(
            'DELETE FROM media_vision_cache WHERE user_id = $1 AND sha256 = ANY($2::text[])',
            [userId, shas],
          )
        }
      }
      const result = await client.query(
        `INSERT INTO ${table}
         SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)
         ON CONFLICT (id) DO UPDATE SET ${updateSet}
         WHERE ${table}.user_id = EXCLUDED.user_id`,
        [JSON.stringify(cleaned)],
      )
      restored[table] = result.rowCount ?? 0
    }

    // user_settings：只合并非敏感设置，凭据类字段一律剔除。
    const settingsRow = body.tables.user_settings?.[0]
    if (settingsRow && typeof settingsRow.settings === 'object' && settingsRow.settings) {
      const cleaned = stripCredentialKeys(settingsRow.settings)
      await client.query(
        `INSERT INTO user_settings (user_id, settings)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (user_id) DO UPDATE SET
           settings = user_settings.settings || EXCLUDED.settings,
           updated_at = now()`,
        [userId, JSON.stringify(cleaned)],
      )
      restored.user_settings = 1
    }

    // 关联表：必须确认父记录属于当前用户（且基于当前事务视图）后才能写入。
    const coveredRows = body.tables.archive_covered_messages ?? []
    if (coveredRows.length > 0) {
      const archiveIds = [...new Set(coveredRows.map((row) => row.archive_id).filter(isString))]
      const messageIds = [...new Set(coveredRows.map((row) => row.message_id).filter(isString))]
      const stageIds = [...new Set(coveredRows.map((row) => row.stage_id).filter(isString))]
      const archives = await ownedIds(client, 'relationship_archives', userId, archiveIds)
      const messages = await ownedIds(client, 'messages', userId, messageIds)
      const stages = await ownedIds(client, 'archive_stages', userId, stageIds)
      const safeRows = coveredRows
        .filter((row) => isString(row.archive_id) && archives.has(row.archive_id))
        .filter((row) => isString(row.message_id) && messages.has(row.message_id))
        .filter((row) => !isString(row.stage_id) || stages.has(row.stage_id))
      if (safeRows.length > 0) {
        const result = await client.query(
          `INSERT INTO archive_covered_messages
             (archive_id, message_id, stage_id, covered_at, status)
           SELECT archive_id, message_id, stage_id, covered_at, status
           FROM jsonb_populate_recordset(NULL::archive_covered_messages, $1::jsonb)
           ON CONFLICT (archive_id, message_id) DO NOTHING`,
          [JSON.stringify(safeRows)],
        )
        restored.archive_covered_messages = result.rowCount ?? 0
      }
    }

    const styleRows = body.tables.style_covered_messages ?? []
    if (styleRows.length > 0) {
      const styleIds = [...new Set(styleRows.map((row) => row.style_id).filter(isString))]
      const messageIds = [...new Set(styleRows.map((row) => row.message_id).filter(isString))]
      const styles = await ownedIds(client, 'contact_styles', userId, styleIds)
      const messages = await ownedIds(client, 'messages', userId, messageIds)
      const safeRows = styleRows
        .filter((row) => isString(row.style_id) && styles.has(row.style_id))
        .filter((row) => isString(row.message_id) && messages.has(row.message_id))
      if (safeRows.length > 0) {
        const result = await client.query(
          `INSERT INTO style_covered_messages (style_id, message_id, covered_at)
           SELECT style_id, message_id, covered_at
           FROM jsonb_populate_recordset(NULL::style_covered_messages, $1::jsonb)
           ON CONFLICT (style_id, message_id) DO NOTHING`,
          [JSON.stringify(safeRows)],
        )
        restored.style_covered_messages = result.rowCount ?? 0
      }
    }

    const memoryRows = body.tables.memory_covered_messages ?? []
    if (memoryRows.length > 0) {
      const contactIds = [...new Set(memoryRows.map((row) => row.contact_id).filter(isString))]
      const messageIds = [...new Set(memoryRows.map((row) => row.message_id).filter(isString))]
      const contacts = await ownedIds(client, 'contacts', userId, contactIds)
      const messages = await ownedIds(client, 'messages', userId, messageIds)
      const safeRows = memoryRows
        .filter((row) => isString(row.contact_id) && contacts.has(row.contact_id))
        .filter((row) => isString(row.message_id) && messages.has(row.message_id))
      if (safeRows.length > 0) {
        const result = await client.query(
          `INSERT INTO memory_covered_messages (user_id, contact_id, message_id, covered_at)
           SELECT $1, contact_id, message_id, covered_at
           FROM jsonb_populate_recordset(NULL::memory_covered_messages, $2::jsonb)
           ON CONFLICT (user_id, contact_id, message_id) DO NOTHING`,
          [userId, JSON.stringify(safeRows)],
        )
        restored.memory_covered_messages = result.rowCount ?? 0
      }
    }

    // 分析复用与用量表（0020）：保持指纹、缓存结果、分段失效标记与变更追踪。
    const callUsageRows = body.tables.analysis_call_usage ?? []
    if (callUsageRows.length > 0) {
      const columns = await columnsFor('analysis_call_usage')
      const allowed = new Set(columns)
      const contactIds = [...new Set(callUsageRows.map((row) => row.contact_id).filter(isString))]
      const sessionIds = [...new Set(callUsageRows.map((row) => row.session_id).filter(isString))]
      const contacts = await ownedIds(client, 'contacts', userId, contactIds)
      const sessions = await ownedIds(client, 'analysis_sessions', userId, sessionIds)
      const cleaned = callUsageRows.map((row) => {
        const next: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(row)) {
          if (allowed.has(key)) next[key] = value
        }
        if (typeof next.id !== 'string' || !z.string().uuid().safeParse(next.id).success) {
          throw new AppError(errorCodes.validation, '备份表 analysis_call_usage 存在无效主键')
        }
        next.user_id = userId
        if (isString(next.contact_id) && !contacts.has(next.contact_id)) next.contact_id = null
        if (isString(next.session_id) && !sessions.has(next.session_id)) next.session_id = null
        // 备份里的 pending 在恢复时不可能仍在执行，转为 unknown 避免唯一索引冲突与永久挂起。
        if (next.status === 'pending') next.status = 'unknown'
        if (next.local_hits === null || next.local_hits === undefined) next.local_hits = 0
        return next
      })
      const updateColumns = columns.filter((column) => column !== 'id' && column !== 'user_id')
      const updateSet = updateColumns
        .map((column) => `${quoteIdent(column)} = EXCLUDED.${quoteIdent(column)}`)
        .join(', ')
      const result = await client.query(
        `INSERT INTO analysis_call_usage
         SELECT * FROM jsonb_populate_recordset(NULL::analysis_call_usage, $1::jsonb)
         ON CONFLICT (id) DO UPDATE SET ${updateSet}
         WHERE analysis_call_usage.user_id = EXCLUDED.user_id`,
        [JSON.stringify(cleaned)],
      )
      restored.analysis_call_usage = result.rowCount ?? 0
    }

    const resultRows = body.tables.analysis_results ?? []
    if (resultRows.length > 0) {
      const callIds = [...new Set(resultRows.map((row) => row.call_id).filter(isString))]
      const sessionIds = [...new Set(resultRows.map((row) => row.session_id).filter(isString))]
      const calls = await ownedIds(client, 'analysis_call_usage', userId, callIds)
      const sessions = await ownedIds(client, 'analysis_sessions', userId, sessionIds)
      const safeRows = resultRows
        .filter((row) => isString(row.call_id) && calls.has(row.call_id))
        .map((row) => ({
          call_id: row.call_id,
          session_id: isString(row.session_id) && sessions.has(row.session_id) ? row.session_id : null,
          result:
            row.result !== null && row.result !== undefined
              ? encryptJsonForRecordSet(row.result)
              : row.result,
        }))
      if (safeRows.length > 0) {
        const result = await client.query(
          `INSERT INTO analysis_results (call_id, session_id, result)
           SELECT call_id, session_id, result
           FROM jsonb_populate_recordset(NULL::analysis_results, $1::jsonb)
           ON CONFLICT (call_id) DO UPDATE SET
             session_id = EXCLUDED.session_id,
             result = EXCLUDED.result`,
          [JSON.stringify(safeRows)],
        )
        restored.analysis_results = result.rowCount ?? 0
      }
    }

    const unitRows = body.tables.analysis_units ?? []
    if (unitRows.length > 0) {
      const sessionIds = [...new Set(unitRows.map((row) => row.session_id).filter(isString))]
      const sessions = await ownedIds(client, 'analysis_sessions', userId, sessionIds)
      const safeRows = unitRows
        .filter((row) => isString(row.session_id) && sessions.has(row.session_id))
        .filter((row) => isString(row.first_id) && Array.isArray(row.ids))
      if (safeRows.length > 0) {
        const result = await client.query(
          `INSERT INTO analysis_units (session_id, first_id, depends_on, ids, invalid)
           SELECT session_id, first_id, depends_on, ids, COALESCE(invalid, false)
           FROM jsonb_populate_recordset(NULL::analysis_units, $1::jsonb)
           ON CONFLICT (session_id, first_id) DO UPDATE SET
             depends_on = EXCLUDED.depends_on,
             ids = EXCLUDED.ids,
             invalid = EXCLUDED.invalid`,
          [JSON.stringify(safeRows)],
        )
        restored.analysis_units = result.rowCount ?? 0
      }
    }

    const changeRows = body.tables.analysis_changes ?? []
    if (changeRows.length > 0) {
      const messageIds = [...new Set(changeRows.map((row) => row.message_id).filter(isString))]
      const messages = await ownedIds(client, 'messages', userId, messageIds)
      const safeRows = changeRows.filter(
        (row) => isString(row.message_id) && messages.has(row.message_id),
      )
      if (safeRows.length > 0) {
        const result = await client.query(
          `INSERT INTO analysis_changes (message_id, user_id, changed_at)
           SELECT message_id, $1, COALESCE(changed_at, clock_timestamp())
           FROM jsonb_populate_recordset(NULL::analysis_changes, $2::jsonb)
           ON CONFLICT (message_id) DO UPDATE SET
             changed_at = EXCLUDED.changed_at
           WHERE analysis_changes.user_id = EXCLUDED.user_id`,
          [userId, JSON.stringify(safeRows)],
        )
        restored.analysis_changes = result.rowCount ?? 0
      }
    }

    await client.query('COMMIT')
    settled = true

    // 数据库事务提交后再写媒体文件，确保回滚或快照失败不留孤儿文件。
    if (pendingMedia.length > 0 || skippedMedia > 0) {
      let restoredFiles = 0
      for (const item of pendingMedia) {
        try {
          await writeMediaFile(item.sha, item.buffer, item.mime)
          restoredFiles += 1
        } catch {
          logger.warn('backup_media_write_failed')
        }
      }
      restored.media_files = restoredFiles
      if (skippedMedia > 0) {
        logger.warn('backup_media_skipped', { count: skippedMedia })
      }
    }
    const totalRestored = Object.values(restored).reduce((sum, count) => sum + count, 0)

    // 恢复后校验：关键业务表的记录数与关联完整性（外键由数据库保证，这里补充可读的核对值）。
    const verify = await pool.query<
      Record<'contacts' | 'conversations' | 'messages' | 'reports' | 'archives' | 'todos', number>
    >(
      `SELECT
         (SELECT count(*) FROM contacts WHERE user_id = $1)::int AS contacts,
         (SELECT count(*) FROM conversations WHERE user_id = $1)::int AS conversations,
         (SELECT count(*) FROM messages WHERE user_id = $1)::int AS messages,
         (SELECT count(*) FROM relationship_reports WHERE user_id = $1)::int AS reports,
         (SELECT count(*) FROM relationship_archives WHERE user_id = $1)::int AS archives,
         (SELECT count(*) FROM todos WHERE user_id = $1)::int AS todos`,
      [userId],
    )

    await recordAudit({
      userId,
      action: 'backup.restore',
      entity: 'user',
      entityId: userId,
      metadata: { totalRecords: totalRestored, mode: 'merge' },
      ip: requestIp(c),
    })
    return c.json(
      ok({
        mode: 'merge',
        restored,
        totalRecords: totalRestored,
        counts: verify.rows[0] ?? null,
        safetySnapshot: snapshotPath,
      }),
    )
  } catch (error) {
    if (!settled) await client.query('ROLLBACK').catch(() => undefined)
    if (error instanceof AppError) throw error
    if (
      error instanceof Error &&
      'code' in error &&
      (error as { code?: string }).code === '23505'
    ) {
      throw new AppError(
        errorCodes.conflict,
        '备份数据与现有数据存在唯一键冲突，本次恢复已整体回滚，未修改任何数据',
        409,
      )
    }
    throw error
  } finally {
    client.release()
  }
})

const deleteDataSchema = z.object({
  confirm: z.enum(['删除全部云端数据', '删除全部本机数据']),
})

/**
 * 删除当前账号的全部业务数据（保留账号、登录会话、非敏感设置与本机 API Key）。
 * 用户必须输入确认短语；删除在单事务中完成，任何失败整体回滚。
 */
backupRoutes.delete('/data', async (c) => {
  const userId = userIdOf(c)
  deleteDataSchema.parse(await c.req.json())

  const result = await deleteAllUserData(userId, requestIp(c))
  return c.json(ok(result))
})

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}
