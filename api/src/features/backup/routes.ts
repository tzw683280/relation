import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

import { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'

import { config } from '../../config.js'
import { localDatabase, pool } from '../../db/pool.js'
import { requireAuth, userIdOf, type AppEnv } from '../../lib/auth.js'
import { recordAudit, requestIp } from '../../lib/audit.js'
import { AppError, errorCodes } from '../../lib/errors.js'
import { ok } from '../../lib/http.js'
import { logger } from '../../lib/logger.js'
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
  'analysis_projects',
  'relationship_reports',
  'analysis_sessions',
  'relationship_archives',
  'archive_stages',
  'personas',
  'persona_messages',
  'persona_memories',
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

async function ownedIds(
  table: 'relationship_archives' | 'messages' | 'archive_stages' | 'contact_styles',
  userId: string,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const result = await pool.query<{ id: string }>(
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

  // user_settings 没有 id 列，单独作为一行设置导出；其中不含任何凭据。
  const settingsResult = await client.query<{ settings: unknown; updated_at: unknown }>(
    'SELECT settings, updated_at FROM user_settings WHERE user_id = $1',
    [userId],
  )
  tables.user_settings = settingsResult.rows.map((row) => ({
    settings: stripCredentialKeys(row.settings ?? {}),
    updated_at: row.updated_at,
  }))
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
        return next
      })
      const updateColumns = columns.filter((column) => column !== 'id' && column !== 'user_id')
      const updateSet = updateColumns
        .map((column) => `${quoteIdent(column)} = EXCLUDED.${quoteIdent(column)}`)
        .join(', ')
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

    // 关联表：必须确认父记录属于当前用户后才能写入。
    const coveredRows = body.tables.archive_covered_messages ?? []
    if (coveredRows.length > 0) {
      const archiveIds = [...new Set(coveredRows.map((row) => row.archive_id).filter(isString))]
      const messageIds = [...new Set(coveredRows.map((row) => row.message_id).filter(isString))]
      const stageIds = [...new Set(coveredRows.map((row) => row.stage_id).filter(isString))]
      const [archives, messages, stages] = await Promise.all([
        ownedIds('relationship_archives', userId, archiveIds),
        ownedIds('messages', userId, messageIds),
        ownedIds('archive_stages', userId, stageIds),
      ])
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
      const [styles, messages] = await Promise.all([
        ownedIds('contact_styles', userId, styleIds),
        ownedIds('messages', userId, messageIds),
      ])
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

    await client.query('COMMIT')
    settled = true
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
 * 删除当前账号的全部业务数据（保留账号、登录会话与本机 API Key）。
 * 用户必须输入确认短语；删除在单事务中完成，任何失败整体回滚。
 */
backupRoutes.delete('/data', async (c) => {
  const userId = userIdOf(c)
  deleteDataSchema.parse(await c.req.json())

  const deleted: Record<string, number> = {}
  const client = await pool.connect()
  let settled = false
  try {
    await client.query('BEGIN')
    // 先删除无 user_id 的关联表，再按外键依赖逆序删除。
    const styleCovered = await client.query(
      `DELETE FROM style_covered_messages
       WHERE style_id IN (SELECT id FROM contact_styles WHERE user_id = $1)`,
      [userId],
    )
    deleted.style_covered_messages = styleCovered.rowCount ?? 0
    const archiveCovered = await client.query(
      `DELETE FROM archive_covered_messages
       WHERE archive_id IN (SELECT id FROM relationship_archives WHERE user_id = $1)`,
      [userId],
    )
    deleted.archive_covered_messages = archiveCovered.rowCount ?? 0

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
      'analysis_sessions',
      'analysis_projects',
      'relationship_reports',
      'messages',
      'conversations',
      'contacts',
      'import_batches',
      'user_settings',
    ] as const
    for (const table of ordered) {
      const result = await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId])
      deleted[table] = result.rowCount ?? 0
    }

    await client.query('COMMIT')
    settled = true
    await recordAudit({
      userId,
      action: 'data.delete_all',
      entity: 'user',
      entityId: userId,
      metadata: { tables: Object.keys(deleted).length },
      ip: requestIp(c),
    })
    return c.json(
      ok({
        deleted,
        totalRecords: Object.values(deleted).reduce((sum, count) => sum + count, 0),
      }),
    )
  } catch (error) {
    if (!settled) await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
})

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}
