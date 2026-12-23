import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { serve } from '@hono/node-server'

import { app } from './app.js'
import { config } from './config.js'
import { runMigrations } from './db/migrate.js'
import { closeDatabase, pool } from './db/pool.js'
import { createPreMigrationSnapshot } from './features/backup/migration-snapshot.js'
import { runPendingCleanupTasks } from './lib/data-deletion.js'
import { isFieldEncryptionEnabled } from './lib/data-crypto.js'
import { runStartupFieldEncryption } from './lib/field-encryption-migrate.js'
import { ensureLocalUser } from './lib/local-user.js'
import { logger, redactText } from './lib/logger.js'
import { addStartupWarning } from './lib/startup-status.js'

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

/**
 * 数据密钥缺失检查。
 *
 * 数据密钥文件只在首次写入敏感字段时才会创建；如果数据库里已经有密文、但密钥文件
 * 不见了（例如被安全软件隔离或手动删除），后续读取会无法解密。这里在启动期只做
 * 检测与提示：不修改、不重写、不删除任何已有数据，也不阻止服务启动。
 */
async function checkDataKeyRing(): Promise<void> {
  if (!isFieldEncryptionEnabled()) return
  if (existsSync(path.join(config.dataDir, 'keys', 'data-keys.json'))) return

  let hasCiphertext = false
  try {
    const result = await pool.query<{ present: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM messages WHERE content LIKE 'enc:%') AS present`,
    )
    hasCiphertext = result.rows[0]?.present === true
  } catch {
    return
  }
  if (!hasCiphertext) return

  logger.error('data_key_file_missing', { code: 'E_DATA_KEY_MISSING' })
  addStartupWarning(
    '本机数据密钥文件缺失，历史聊天内容暂时无法解密；原始数据已保留，请勿删除数据目录',
  )
}

async function bootstrapLocal(): Promise<void> {
  const migrationsDir = resolveMigrationsDir()
  const applied = await runMigrations(migrationsDir, {
    beforeApply: createPreMigrationSnapshot,
  })
  await checkDataKeyRing()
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

  // 启动时执行一次文件清理重试；失败保留在 cleanup_tasks，不影响服务启动。
  await runPendingCleanupTasks()
    .then((result) => {
      if (result.processed > 0) logger.info('cleanup_tasks_run', result)
    })
    .catch(() => logger.warn('cleanup_tasks_unavailable'))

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
      // 历史明文加密放在监听之后，避免大批量消息拖过 Launcher 的启动等待。
      if (isFieldEncryptionEnabled()) void runStartupFieldEncryption()
    },
  )
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    // Launcher 会通过关闭 stdin 触发退出，但 WebView2 可能仍持有 keep-alive 连接，
    // 导致 server.close 迟迟不回调。短暂宽限后主动断开，确保数据库能正常关闭。
    const httpServer = server as unknown as { closeAllConnections?: () => void }
    const forceClose = setTimeout(() => {
      try {
        httpServer.closeAllConnections?.()
      } catch {
        // 旧版本 Node 没有该方法时依赖 Launcher 的超时兜底。
      }
    }, 2_000)
    forceClose.unref()
    server.close((error) => {
      clearTimeout(forceClose)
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
  logger.error('startup_failed', {
    code: 'E_STARTUP_FAILED',
    summary: error instanceof Error ? redactText(error.message).slice(0, 200) : 'unknown error',
  })
  void closeDatabase().catch(() => undefined)
  process.exitCode = 1
  // 兜底：如果初始化失败后仍有句柄未释放，3 秒后强制退出，
  // 避免 Launcher 在健康检查上空等 90 秒。
  setTimeout(() => process.exit(1), 3_000).unref()
})
