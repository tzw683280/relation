import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { serve } from '@hono/node-server'

import { app } from './app.js'
import { config } from './config.js'
import { runMigrations } from './db/migrate.js'
import { closeDatabase } from './db/pool.js'
import { ensureLocalUser } from './lib/local-user.js'
import { logger } from './lib/logger.js'

/**
 * 迁移目录解析顺序：显式环境变量 → 工作目录下 migrations → 相对于本文件（dist/ 或 src/）。
 * 安装包中 api/migrations 与 dist 同级，因此第三种方式在发行版中稳定可用。
 */
function resolveMigrationsDir(): string {
  if (config.migrationsDir) return config.migrationsDir
  const fromCwd = path.resolve(process.cwd(), 'migrations')
  if (existsSync(fromCwd)) return fromCwd
  return fileURLToPath(new URL('../migrations', import.meta.url))
}

async function bootstrapLocal(): Promise<void> {
  const migrationsDir = resolveMigrationsDir()
  const applied = await runMigrations(migrationsDir)
  await ensureLocalUser()
  logger.info('local_mode_ready', {
    dataDir: config.dataDir,
    appliedMigrations: applied.length,
    webRoot: config.webRoot,
  })
}

async function main(): Promise<void> {
  if (config.localMode) {
    await bootstrapLocal()
  }

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      // 本地优先模式只监听回环地址，不暴露局域网或公网。
      hostname: config.localMode ? '127.0.0.1' : undefined,
    },
    (info) => {
      logger.info(`Relation API 已启动`, { port: info.port, localMode: config.localMode })
      console.log(`Relation API listening on http://localhost:${info.port}`)
    },
  )
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    server.close((error) => {
      void closeDatabase().catch(() => { process.exitCode = 1 }).finally(() => {
        if (error) process.exitCode = 1
        process.stdin.pause()
      })
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  if (process.env.RELATION_SHUTDOWN_ON_STDIN_END === 'true') {
    process.stdin.once('end', stop)
    process.stdin.resume()
  }
}

main().catch((error) => {
  logger.error('Relation API 启动失败', {
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  })
  console.error('[startup] Relation API 启动失败：', error instanceof Error ? error.message : error)
  process.exitCode = 1
  void closeDatabase().catch(() => undefined)
})
