import { z } from 'zod'

import { openDatabase } from '@/lib/db'
import { SCHEMA_VERSION } from '@/lib/db/schema'

/**
 * 数据迁移框架。
 *
 * 结构迁移由 Dexie `version(n).stores()` 在升级事务内完成（必须秒级）；
 * 需要遍历/重算/重加密的数据迁移放在这里，按 id 记录已执行项，可重复运行且幂等。
 * 每个迁移必须自行保证幂等：中断后重跑不会产生重复数据。
 */
export interface DataMigration {
  id: string
  description: string
  run: () => Promise<void>
}

export const DATA_MIGRATIONS: readonly DataMigration[] = []

const APPLIED_KEY = 'dataMigrations'
const SCHEMA_VERSION_KEY = 'schemaVersion'
const appliedSchema = z.array(z.string())

export async function runDataMigrations(
  migrations: readonly DataMigration[] = DATA_MIGRATIONS,
): Promise<string[]> {
  const db = await openDatabase()
  const record = await db.settings.get(APPLIED_KEY)
  const parsed = appliedSchema.safeParse(record?.value)
  const applied = new Set(parsed.success ? parsed.data : [])
  const executed: string[] = []

  for (const migration of migrations) {
    if (applied.has(migration.id)) continue
    await migration.run()
    applied.add(migration.id)
    await db.settings.put({
      key: APPLIED_KEY,
      value: [...applied],
      updatedAt: Date.now(),
    })
    executed.push(migration.id)
  }

  await db.settings.put({
    key: SCHEMA_VERSION_KEY,
    value: SCHEMA_VERSION,
    updatedAt: Date.now(),
  })
  return executed
}

export async function readSchemaVersion(): Promise<number> {
  const db = await openDatabase()
  const record = await db.settings.get(SCHEMA_VERSION_KEY)
  return typeof record?.value === 'number' ? record.value : SCHEMA_VERSION
}
