import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import { config } from '../config.js'
import { logger, redactText } from '../lib/logger.js'
import { pool } from './pool.js'

const execFileAsync = promisify(execFile)

/**
 * 版本化迁移器。
 *
 * 设计原则（与「用户数据永久保留」要求一致）：
 * - 只执行 migrations 目录中尚未执行的 .sql；历史迁移文件永远保留；
 * - 每个迁移独立事务，失败只回滚当前迁移，不记录为已执行，后续迁移停止；
 * - schema_migration_runs 记录每次执行的状态、校验和、耗时可选的备份路径；
 * - 禁止迁移中出现会清空或删除用户数据的语句；
 * - 默认尝试 pg_dump 备份；没有 pg_dump 时明确警告，依赖事务回滚保证原始数据。
 */

const MIGRATION_LOCK_KEY = 'relation-ai:migrate'
const MAX_ERROR_LENGTH = 2000

interface MigrationFile {
  name: string
  sql: string
  checksum: string
}

export interface MigrationRun {
  id: number
  name: string
  checksum: string
  status: 'running' | 'succeeded' | 'failed' | 'legacy'
  error: string | null
  backupPath: string | null
  startedAt: string
  finishedAt: string | null
}

export function checksumSql(sql: string): string {
  return createHash('sha256').update(sql).digest('hex')
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
}

/**
 * 迁移禁止清空/删除用户数据。
 * 允许 DROP CONSTRAINT（例如 0009 重建状态约束），但拒绝删除表、列、schema、类型，
 * 以及 TRUNCATE 或 DELETE FROM。
 */
export function assertNoDestructiveSql(sql: string): void {
  const normalized = stripSqlComments(sql)
  const forbidden: Array<{ pattern: RegExp; message: string }> = [
    { pattern: /\bDROP\s+TABLE\b/i, message: '禁止在迁移中删除表' },
    { pattern: /\bDROP\s+COLUMN\b/i, message: '禁止在迁移中删除字段' },
    { pattern: /\bDROP\s+SCHEMA\b/i, message: '禁止在迁移中删除 schema' },
    { pattern: /\bDROP\s+DATABASE\b/i, message: '禁止在迁移中删除数据库' },
    { pattern: /\bDROP\s+TYPE\b/i, message: '禁止在迁移中删除类型' },
    { pattern: /\bTRUNCATE\b/i, message: '禁止在迁移中清空表' },
    { pattern: /\bDELETE\s+FROM\b/i, message: '禁止在迁移中删除业务数据' },
  ]
  for (const rule of forbidden) {
    if (rule.pattern.test(normalized)) {
      throw new Error(`${rule.message}。请改为新增字段/表并保留旧数据。`)
    }
  }
}

async function loadMigrationFiles(migrationsDir: string): Promise<MigrationFile[]> {
  const names = (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort()
  const files: MigrationFile[] = []
  for (const name of names) {
    const sql = await readFile(path.join(migrationsDir, name), 'utf8')
    files.push({ name, sql, checksum: checksumSql(sql) })
  }
  return files
}

async function ensureInfrastructure(): Promise<void> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
  )
  await pool.query(
    `CREATE TABLE IF NOT EXISTS schema_migration_runs (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      backup_path TEXT,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      finished_at TIMESTAMPTZ
    )`,
  )
  await pool.query(
    `CREATE INDEX IF NOT EXISTS idx_schema_migration_runs_name
       ON schema_migration_runs(name, started_at DESC)`,
  )
}

/** 旧版本已执行但没有执行记录的迁移：补一条 legacy 记录，不重跑、不阻断升级。 */
async function recordLegacyRuns(files: MigrationFile[], applied: Set<string>): Promise<void> {
  for (const file of files) {
    if (!applied.has(file.name)) continue
    const existing = await pool.query(
      'SELECT 1 FROM schema_migration_runs WHERE name = $1 LIMIT 1',
      [file.name],
    )
    if (existing.rows.length > 0) continue
    await pool.query(
      `INSERT INTO schema_migration_runs (name, checksum, status, error, finished_at)
       VALUES ($1,$2,'legacy','旧版本执行，未记录校验和', now())`,
      [file.name, file.checksum],
    )
  }
}

/** 已记录校验和的成功迁移若文件被改动，停止升级并提示，而不是静默重跑。 */
async function assertAppliedChecksums(files: MigrationFile[], applied: Set<string>): Promise<void> {
  for (const file of files) {
    if (!applied.has(file.name)) continue
    const result = await pool.query<{ checksum: string; status: string }>(
      `SELECT checksum, status FROM schema_migration_runs
       WHERE name = $1 AND status = 'succeeded'
       ORDER BY started_at DESC LIMIT 1`,
      [file.name],
    )
    const row = result.rows[0]
    if (row && row.checksum !== file.checksum) {
      throw new Error(
        `已执行的迁移 ${file.name} 内容与记录不一致。为避免破坏已升级的数据库，迁移已停止，请恢复该迁移文件。`,
      )
    }
  }
}

async function createBackupIfPossible(): Promise<string | null> {
  if (config.localMode) {
    // 本地模式没有 pg_dump；数据目录本身由用户备份功能负责保护。
    return null
  }
  const mode = (process.env.MIGRATION_BACKUP ?? 'auto').toLowerCase()
  if (mode === 'off') return null

  const backupDir = process.env.MIGRATION_BACKUP_DIR
    ? path.resolve(process.env.MIGRATION_BACKUP_DIR)
    : path.resolve(process.cwd(), 'backups')
  const fileName = `relation-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`
  const filePath = path.join(backupDir, fileName)

  try {
    await mkdir(backupDir, { recursive: true })
    await execFileAsync(
      'pg_dump',
      ['--format=custom', '--no-owner', '--no-privileges', '--file', filePath, config.databaseUrl],
      { timeout: 120_000, windowsHide: true },
    )
    logger.info('migration_backup_created', { code: 'OK' })
    return filePath
  } catch (error) {
    const isMissing =
      error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT'
    const message = isMissing
      ? '未找到 pg_dump，无法创建升级前备份；将依赖逐迁移事务回滚保证原始数据不丢失。'
      : 'pg_dump 备份失败；将依赖逐迁移事务回滚保证原始数据不丢失。'
    if (mode === 'required') {
      throw new Error(`${message} 已设置 MIGRATION_BACKUP=required，升级已停止。`)
    }
    console.warn(`[migrate] ${message}`)
    return null
  }
}

function truncateError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return redactText(message).slice(0, MAX_ERROR_LENGTH)
}

async function startRun(name: string, checksum: string, backupPath: string | null): Promise<number> {
  const result = await pool.query<{ id: number }>(
    `INSERT INTO schema_migration_runs (name, checksum, status, backup_path)
     VALUES ($1,$2,'running',$3) RETURNING id`,
    [name, checksum, backupPath],
  )
  return Number(result.rows[0]?.id)
}

async function finishRun(
  id: number,
  status: 'succeeded' | 'failed',
  error: string | null,
): Promise<void> {
  await pool.query(
    `UPDATE schema_migration_runs
     SET status = $2, error = $3, finished_at = now()
     WHERE id = $1`,
    [id, status, error],
  )
}

/**
 * 本地模式（PGlite）不加载 pgcrypto 扩展：PostgreSQL 13+ 已内置 gen_random_uuid()。
 * 迁移文件的校验和仍按原始内容计算，执行时才剥离扩展语句。
 */
function sqlForEnvironment(sql: string): string {
  if (!config.localMode) return sql
  return sql.replace(/CREATE\s+EXTENSION[^;]*;/gi, '-- [local] CREATE EXTENSION skipped\n')
}

export interface MigrationHooks {
  /**
   * 在执行待应用的迁移之前调用（只在确实有待应用迁移时触发，
   * 因此不会每次启动都产生备份）。抛错会中止本次迁移。
   */
  beforeApply?: (pending: string[]) => Promise<void>
}

export async function runMigrations(
  migrationsDir: string,
  hooks?: MigrationHooks,
): Promise<string[]> {
  const client = await pool.connect()
  try {
    if (!config.localMode) {
      const lock = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [MIGRATION_LOCK_KEY],
      )
      if (!lock.rows[0]?.locked) {
        throw new Error('另一个迁移进程正在运行，请稍后重试。')
      }
    }

    try {
      await ensureInfrastructure()
      const files = await loadMigrationFiles(migrationsDir)
      const appliedResult = await pool.query<{ name: string }>(
        'SELECT name FROM schema_migrations',
      )
      const applied = new Set(appliedResult.rows.map((row) => row.name))

      await recordLegacyRuns(files, applied)
      await assertAppliedChecksums(files, applied)

      const pending = files.filter((file) => !applied.has(file.name))
      if (pending.length === 0) return []

      for (const file of pending) assertNoDestructiveSql(file.sql)

      // 升级前保护：只在有待应用迁移时创建快照，避免每次启动重复备份。
      await hooks?.beforeApply?.(pending.map((file) => file.name))

      const backupPath = await createBackupIfPossible()
      const done: string[] = []

      for (const file of pending) {
        const runId = await startRun(file.name, file.checksum, backupPath)
        try {
          await client.query('BEGIN')
          await client.query(sqlForEnvironment(file.sql))
          await client.query(
            'INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING',
            [file.name],
          )
          await client.query('COMMIT')
          await finishRun(runId, 'succeeded', null)
          done.push(file.name)
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {})
          await finishRun(runId, 'failed', truncateError(error)).catch(() => {})
          throw new Error(`迁移 ${file.name} 失败，已回滚且未标记为已执行：${truncateError(error)}`)
        }
      }

      return done
    } finally {
      if (!config.localMode) {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_KEY]).catch(
          () => {},
        )
      }
    }
  } finally {
    client.release()
  }
}
