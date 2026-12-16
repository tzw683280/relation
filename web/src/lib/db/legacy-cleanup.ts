import Dexie from 'dexie'

import { openDatabase, relationDb } from '@/lib/db'
import { RELATION_DB_NAME } from '@/lib/db/schema'
import { AppError, errorCodes } from '@/lib/errors'

/**
 * 旧版本地数据库（IndexedDB `relation-ai` v2）的业务数据清理。
 *
 * 背景：当前版本的业务数据已经迁到本机 PGlite / 云端，`relation-ai` 只保留
 * 历史数据、RABK v1 备份所需结构与设备密钥。这里只清理业务表，绝不删除整个
 * IndexedDB，也不触碰独立的 `relation_ai_secrets`（设备密钥与 API Key）。
 *
 * 安全约束：
 * - 必须先由「迁移到当前数据空间」记录一次「无未迁移项」的完成标记；
 * - 调用方必须显式传入 `{ confirm: true }`；
 * - 保留 deviceKeys、vaultMeta、settings 以及全部 store 定义，RABK 恢复仍可用。
 */

/** 旧版业务表：清理时会逐表清空，但保留 store 定义。 */
export const LEGACY_BUSINESS_STORES = [
  'contacts',
  'conversations',
  'participants',
  'messages',
  'importJobs',
  'reports',
  'reportSnapshots',
  'evidence',
  'personas',
  'personaMemories',
  'advisorSessions',
  'advisorMessages',
  'simulationSessions',
  'simulationMessages',
  'usageLogs',
  'providerConfigs',
  'jobs',
  'contactKeys',
] as const

/** 必须保留的表：设备密钥、保险库元数据与迁移标记/偏好。 */
export const LEGACY_PRESERVED_STORES = ['deviceKeys', 'vaultMeta', 'settings'] as const

export const LEGACY_MIGRATION_MARKER_KEY = 'legacyMigration'

export interface LegacyMigrationRecord {
  attemptedAt: number
  /** 只有全部可读数据都能导入/确认已存在时才为 true。 */
  completed: boolean
  unsupported: number
  errors: number
}

export interface LegacyCleanupStatus {
  /** 旧版本地数据库是否存在；不存在时不会创建空库。 */
  exists: boolean
  stores: Record<string, number>
  total: number
  migration: LegacyMigrationRecord | null
  canCleanup: boolean
  /** 面向用户的阻断原因；可清理时为空字符串。 */
  reason: string
}

function emptyStatus(reason: string): LegacyCleanupStatus {
  return {
    exists: false,
    stores: {},
    total: 0,
    migration: null,
    canCleanup: false,
    reason,
  }
}

export async function readLegacyMigrationRecord(): Promise<LegacyMigrationRecord | null> {
  if (!(await Dexie.exists(RELATION_DB_NAME))) return null
  const db = await openDatabase()
  const row = await db.settings.get(LEGACY_MIGRATION_MARKER_KEY)
  const value = row?.value
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  return {
    attemptedAt: typeof record.attemptedAt === 'number' ? record.attemptedAt : 0,
    completed: record.completed === true,
    unsupported: typeof record.unsupported === 'number' ? record.unsupported : 0,
    errors: typeof record.errors === 'number' ? record.errors : 0,
  }
}

/** 检测旧版业务表；只读计数，不修改任何记录。 */
export async function inspectLegacyBusinessData(): Promise<LegacyCleanupStatus> {
  if (!(await Dexie.exists(RELATION_DB_NAME))) {
    return emptyStatus('未检测到旧版本地数据库')
  }

  const db = await openDatabase()
  const entries = await Promise.all(
    LEGACY_BUSINESS_STORES.map(async (store) => {
      const count = await db.table(store).count()
      return [store, count] as const
    }),
  )
  const stores = Object.fromEntries(entries.filter(([, count]) => count > 0))
  const total = entries.reduce((sum, [, count]) => sum + count, 0)
  const migration = await readLegacyMigrationRecord()

  let reason = ''
  if (total === 0) {
    reason = '没有可清理的旧版业务数据'
  } else if (!migration) {
    reason = '尚未记录迁移完成状态，请先执行「旧设备历史数据迁移」'
  } else if (!migration.completed) {
    reason = '上次迁移仍有未完成或无法迁移的数据，暂不允许清理'
  }

  return {
    exists: true,
    stores,
    total,
    migration,
    canCleanup: total > 0 && migration?.completed === true,
    reason,
  }
}

/** 是否存在旧版业务数据；不存在时不会创建数据库。 */
export async function hasLegacyBusinessData(): Promise<boolean> {
  const status = await inspectLegacyBusinessData()
  return status.total > 0
}

/** 记录一次迁移结果；只有无错误、无未迁移项时才标记完成。 */
export async function recordLegacyMigrationCompletion(input: {
  completed: boolean
  unsupported: number
  errors: number
}): Promise<void> {
  const db = await openDatabase()
  const record: LegacyMigrationRecord = {
    attemptedAt: Date.now(),
    completed: input.completed,
    unsupported: Math.max(0, input.unsupported),
    errors: Math.max(0, input.errors),
  }
  await db.settings.put({
    key: LEGACY_MIGRATION_MARKER_KEY,
    value: record,
    updatedAt: record.attemptedAt,
  })
}

/**
 * 清理旧版业务表。
 *
 * 只允许在迁移完成标记为 true 且用户显式确认后执行；保留表与 store 结构不变，
 * 因此之后仍可用 RABK v1 备份恢复，也仍能导出空备份。
 */
export async function cleanupLegacyBusinessData(options: { confirm: true }): Promise<{
  cleared: Record<string, number>
  total: number
}> {
  if (options.confirm !== true) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: '清理旧版业务数据需要显式确认',
    })
  }

  const status = await inspectLegacyBusinessData()
  if (!status.exists || status.total === 0) {
    return { cleared: {}, total: 0 }
  }
  if (!status.migration?.completed) {
    throw new AppError({
      code: errorCodes.validationFailed,
      message: status.reason || '旧版业务数据尚未完成迁移，已拒绝清理',
    })
  }

  const db = relationDb()
  const cleared: Record<string, number> = {}
  const stores: string[] = [...LEGACY_BUSINESS_STORES]
  await db.transaction('rw', stores, async () => {
    for (const store of stores) {
      const table = db.table(store)
      cleared[store] = await table.count()
      await table.clear()
    }
  })

  return {
    cleared,
    total: Object.values(cleared).reduce((sum, count) => sum + count, 0),
  }
}

/**
 * 「删除本机全部业务数据」成功后使用：直接清空旧库业务表。
 *
 * 此时用户已明确删除全部业务数据，因此不再要求迁移完成标记；
 * 仍然保留设备密钥、vaultMeta、settings 与全部 store 结构，
 * 不删除整个 IndexedDB，也不触碰用户自行保存的备份文件。
 */
export async function clearLegacyBusinessData(): Promise<{
  cleared: Record<string, number>
  total: number
}> {
  if (typeof indexedDB === 'undefined') return { cleared: {}, total: 0 }
  if (!(await Dexie.exists(RELATION_DB_NAME))) return { cleared: {}, total: 0 }

  const db = await openDatabase()
  const cleared: Record<string, number> = {}
  const stores: string[] = [...LEGACY_BUSINESS_STORES]
  await db.transaction('rw', stores, async () => {
    for (const store of stores) {
      const table = db.table(store)
      cleared[store] = await table.count()
      await table.clear()
    }
  })

  return {
    cleared,
    total: Object.values(cleared).reduce((sum, count) => sum + count, 0),
  }
}
