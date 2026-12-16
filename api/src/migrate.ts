import path from 'node:path'
import process from 'node:process'

import { runMigrations } from './db/migrate.js'
import { closeDatabase } from './db/pool.js'
import { redactText } from './lib/logger.js'

const migrationsDir = path.resolve(process.cwd(), 'migrations')

async function main(): Promise<void> {
  try {
    const applied = await runMigrations(migrationsDir)
    if (applied.length === 0) {
      console.log('[migrate] 无待执行的迁移，数据库结构已是最新。')
    } else {
      console.log(`[migrate] 已应用 ${applied.length} 个迁移：${applied.join(', ')}`)
    }
  } finally {
    await closeDatabase()
  }
}

main().catch((err) => {
  console.error('[migrate] 迁移失败：', redactText(err instanceof Error ? err.message : String(err)))
  process.exitCode = 1
})
