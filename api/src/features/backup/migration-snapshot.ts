import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

import { config } from '../../config.js'
import { localDatabase } from '../../db/pool.js'
import { logger } from '../../lib/logger.js'
import { protectSnapshot } from './protect-snapshot.js'

/**
 * 升级（数据库迁移）前的恢复快照。
 *
 * 本地模式没有 pg_dump，只能对整个数据目录做一致快照。调用点固定在
 * 「数据库刚打开、服务尚未开始监听、还没有任何请求」的启动阶段，
 * 因此不会出现快照期间有事务在写的情况。
 *
 * 正式安装版（NODE_ENV=production）要求快照「创建 + 校验」全部成功后才允许迁移；
 * 任一步失败都会中止迁移并提示，现有数据不会被修改。开发环境只告警，便于本地调试。
 */

/** 只保留最近三次升级快照，避免反复升级把磁盘占满。 */
const MAX_SNAPSHOTS = 3

/** PostgreSQL 数据目录必须包含的标识文件；用来确认快照不是空包。 */
const PG_VERSION_MARKER = Buffer.from('PG_VERSION')

/** 出现这些目录说明数据目录与用户数据混在一起，不适合整目录快照。 */
const SHARED_DIRECTORIES = ['Launcher', 'media', 'qq-avatars', 'wechat-cache', 'backups']

export function isDedicatedDataDirectory(dataDir: string): boolean {
  return !SHARED_DIRECTORIES.some((name) => existsSync(path.join(dataDir, name)))
}

/**
 * 快照一致性校验：
 * - gzip 解压成功（同时验证 CRC，能发现写入/截断损坏）；
 * - 解压结果非空，且包含 PostgreSQL 的 PG_VERSION 标识。
 */
export function verifySnapshot(bytes: Uint8Array): void {
  let archive: Buffer
  try {
    archive = gunzipSync(bytes)
  } catch {
    throw new Error('快照解压校验失败')
  }
  if (archive.length === 0) throw new Error('快照内容为空')
  if (!archive.includes(PG_VERSION_MARKER)) throw new Error('快照缺少数据库标识文件')
}

async function prune(directory: string, keep: number): Promise<void> {
  const names = (await readdir(directory))
    .filter((name) => /^pre-migration-.*\.tgz\.dpapi$/.test(name))
    .sort()
  const stale = names.slice(0, Math.max(0, names.length - keep))
  await Promise.all(
    stale.map((name) => unlink(path.join(directory, name)).catch(() => undefined)),
  )
}

export async function createPreMigrationSnapshot(pending: string[]): Promise<void> {
  if (!localDatabase) return

  if (!isDedicatedDataDirectory(config.dataDir)) {
    logger.warn('pre_migration_snapshot_skipped', {
      code: 'E_NOT_DEDICATED_DIR',
      pending: pending.length,
    })
    return
  }

  // 正式安装版必须校验通过才继续迁移；开发环境失败只告警。
  const required = config.isProduction
  const backupDir = path.join(path.dirname(config.dataDir), 'backups')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = path.join(backupDir, `pre-migration-${stamp}-${randomUUID()}.tgz.dpapi`)
  const temporary = `${target}.part`

  try {
    await mkdir(backupDir, { recursive: true })
    const dump = await localDatabase.dump()
    verifySnapshot(dump)
    await protectSnapshot(dump, temporary)
    await rename(temporary, target)
    const info = await stat(target)
    if (info.size <= 0) throw new Error('快照写入为空文件')
    logger.info('pre_migration_snapshot_created', { pending: pending.length })
    await prune(backupDir, MAX_SNAPSHOTS).catch(() => undefined)
  } catch (error) {
    // 清掉本次未通过校验的半成品，避免留下无法恢复的坏快照。
    await unlink(temporary).catch(() => undefined)
    await unlink(target).catch(() => undefined)
    if (required) {
      logger.error('pre_migration_snapshot_failed', {
        code: 'E_SNAPSHOT_REQUIRED',
        reason: error instanceof Error ? error.message : 'unknown',
      })
      throw new Error(
        '升级前安全快照创建或校验失败，已停止数据库升级；现有数据未被修改，请检查磁盘空间后重试',
      )
    }
    logger.warn('pre_migration_snapshot_failed', { code: 'E_SNAPSHOT' })
  }
}
