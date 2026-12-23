import path from 'node:path'
import process from 'node:process'

import { closeDatabase } from '../db/pool.js'
import {
  currentKeyId,
  isFieldEncryptionEnabled,
  keyFilePathForAudit,
  pruneInactiveKeys,
  rotateDataKey,
  selfTest,
} from '../lib/data-crypto.js'
import {
  createEncryptionSnapshot,
  listAvailableFields,
  migrateField,
  restoreEncryptionSnapshot,
  scanFieldStats,
} from '../lib/field-encryption-migrate.js'

/**
 * 敏感字段加密迁移工具（消息正文、报告正文、阶段报告、分析会话、
 * 沟通顾问对话、待办内容、人物表达风格档案）。
 *
 * 本机 API 启动后会自动加密历史明文。本工具保留给校验、轮换密钥和快照回滚。
 *
 * 用法：
 *   npm run encrypt-data -- --dry-run          # 只统计，不写入
 *   npm run encrypt-data -- --batch=200        # 分批加密历史明文（默认 200，先自动快照）
 *   npm run encrypt-data -- --no-snapshot      # 跳过快照（不推荐）
 *   npm run encrypt-data -- --verify           # 只校验加密覆盖率与可解密性
 *   npm run encrypt-data -- --rotate           # 轮换密钥并重加密，旧密钥保留
 *   npm run encrypt-data -- --rotate --prune   # 校验无旧密钥密文后删除旧密钥
 *   npm run encrypt-data -- --restore-snapshot <文件>   # 用 DPAPI 快照回滚为明文
 *
 * 注意：本工具不会自动删除数据库文件，也不会改动表结构；迁移可重复执行。
 * 运行前需先停止正在使用同一数据目录的本机 API。
 */

interface Args {
  dryRun: boolean
  verify: boolean
  rotate: boolean
  prune: boolean
  snapshot: boolean
  batch: number
  restoreSnapshot: string | null
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    dryRun: argv.includes('--dry-run'),
    verify: argv.includes('--verify'),
    rotate: argv.includes('--rotate'),
    prune: argv.includes('--prune'),
    snapshot: !argv.includes('--no-snapshot'),
    batch: 200,
    restoreSnapshot: null,
  }
  const batch = argv.find((item) => item.startsWith('--batch='))
  if (batch) {
    const value = Number(batch.slice('--batch='.length))
    if (Number.isFinite(value) && value > 0) args.batch = Math.min(Math.floor(value), 5000)
  }
  const restoreIndex = argv.indexOf('--restore-snapshot')
  const restoreValue = restoreIndex >= 0 ? argv[restoreIndex + 1] : undefined
  if (restoreValue) args.restoreSnapshot = restoreValue
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (!isFieldEncryptionEnabled()) {
    throw new Error('字段加密未启用：请在本地模式（RELATION_LOCAL_MODE=true）或显式设置 RELATION_FIELD_ENCRYPTION=true 后重试')
  }
  if (!selfTest()) throw new Error('数据密钥自检失败，已中止')
  console.log(`[data-crypto] 密钥文件：${keyFilePathForAudit()}（内容不输出）；当前密钥：${currentKeyId()}`)

  const fields = await listAvailableFields()
  for (const item of fields) {
    console.log(`[field] ${item.table}.${item.column}`)
  }

  if (args.restoreSnapshot) {
    await restoreEncryptionSnapshot(args.restoreSnapshot, fields)
    console.log('[restore] 已按快照还原敏感字段')
    return
  }

  if (args.rotate) {
    const { previous, active } = rotateDataKey()
    console.log(`[rotate] 新密钥 ${active} 已生效，旧密钥 ${previous} 保留用于解密历史数据`)
  }

  if (args.verify) {
    for (const item of fields) {
      const stats = await scanFieldStats(item)
      console.log(
        `[verify] ${item.table}.${item.column}: 总数 ${stats.total}，已加密 ${stats.encrypted}，明文 ${stats.plain}，空 ${stats.empty}，无法解密 ${stats.undecryptable}`,
      )
      if (stats.undecryptable > 0) process.exitCode = 2
    }
    return
  }

  let snapshot: string | null = null
  if (args.snapshot && !args.dryRun) {
    snapshot = await createEncryptionSnapshot(fields)
    console.log(`[snapshot] 已创建 DPAPI 加密快照：${path.basename(snapshot)}`)
  }

  for (const item of fields) {
    const before = await scanFieldStats(item)
    const result = await migrateField(item, {
      dryRun: args.dryRun,
      rotate: args.rotate,
      batch: args.batch,
      plaintextOnly: !args.rotate,
    })
    const after = args.dryRun ? before : await scanFieldStats(item)
    console.log(
      `[migrate] ${item.table}.${item.column}: 转换 ${result.converted}，跳过 ${result.skipped}，失败 ${result.failed}；加密后 ${after.encrypted}/${after.total}`,
    )
    if (result.failed > 0) process.exitCode = 3
  }

  if (args.prune) {
    let leftover = 0
    let foreignKey = 0
    const active = currentKeyId()
    for (const item of fields) {
      const stats = await scanFieldStats(item)
      if (stats.undecryptable > 0) leftover += 1
      if (stats.keyIds.some((id) => id !== active)) foreignKey += 1
    }
    if (leftover > 0 || foreignKey > 0) {
      console.log('[prune] 仍存在无法解密或使用旧密钥的数据，已跳过密钥清理')
      process.exitCode = 4
      return
    }
    const removed = pruneInactiveKeys()
    console.log(`[prune] 已删除 ${removed.length} 把旧密钥`)
  }

  if (snapshot) console.log(`[done] 如需回滚：npm run encrypt-data -- --restore-snapshot "${snapshot}"`)
}

main()
  .catch((error: unknown) => {
    console.error(`[encrypt-data] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
  .finally(() => {
    void closeDatabase()
  })
