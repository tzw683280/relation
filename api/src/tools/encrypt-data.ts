import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { gzipSync, gunzipSync } from 'node:zlib'

import { config } from '../config.js'
import { closeDatabase, pool } from '../db/pool.js'
import {
  currentKeyId,
  decryptJson,
  decryptText,
  encryptJson,
  encryptText,
  isEncryptedField,
  isFieldEncryptionEnabled,
  keyFilePathForAudit,
  protectBuffer,
  pruneInactiveKeys,
  rotateDataKey,
  selfTest,
  unprotectBuffer,
} from '../lib/data-crypto.js'

/**
 * 敏感字段加密迁移工具（消息正文、报告正文、阶段报告、分析会话、
 * 沟通顾问对话、待办内容、人物表达风格档案）。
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

const TABLES = [
  { table: 'messages', column: 'content', kind: 'text' as const },
  { table: 'relationship_reports', column: 'content', kind: 'json' as const },
  { table: 'archive_stages', column: 'report_content', kind: 'json' as const },
  // 分析会话中含有聊天原文副本、阅读记忆、报告草稿与失败诊断，必须同批加密。
  { table: 'analysis_sessions', column: 'messages', kind: 'json' as const },
  { table: 'analysis_sessions', column: 'memory', kind: 'json' as const },
  { table: 'analysis_sessions', column: 'report_draft', kind: 'json' as const },
  { table: 'analysis_sessions', column: 'requests', kind: 'json' as const },
  { table: 'analysis_sessions', column: 'last_error', kind: 'json' as const },
  { table: 'analysis_sessions', column: 'focus', kind: 'json' as const },
  // 沟通顾问的用户问题、AI 建议与会话内容同样属于敏感正文。
  { table: 'advisor_consultations', column: 'title', kind: 'text' as const },
  { table: 'advisor_consultations', column: 'problem', kind: 'text' as const },
  { table: 'advisor_consultations', column: 'other_message', kind: 'text' as const },
  { table: 'advisor_consultations', column: 'intent', kind: 'text' as const },
  { table: 'advisor_consultations', column: 'messages', kind: 'json' as const },
  // 待办标题/描述/备注可能包含聊天中的具体事项与人物。
  { table: 'todos', column: 'title', kind: 'text' as const },
  { table: 'todos', column: 'description', kind: 'text' as const },
  { table: 'todos', column: 'note', kind: 'text' as const },
  { table: 'todo_scan_candidates', column: 'title', kind: 'text' as const },
  { table: 'todo_scan_candidates', column: 'description', kind: 'text' as const },
  // 人物表达风格档案（含历史版本与旧版导入档案）。
  { table: 'contact_styles', column: 'profile', kind: 'json' as const },
  { table: 'contact_style_versions', column: 'profile', kind: 'json' as const },
  { table: 'contact_legacy_styles', column: 'profile', kind: 'json' as const },
  // 长期记忆正文、历史版本与画像摘要。
  { table: 'memory_entries', column: 'content', kind: 'text' as const },
  { table: 'memory_entries', column: 'detail', kind: 'text' as const },
  { table: 'memory_versions', column: 'content', kind: 'text' as const },
  { table: 'memory_versions', column: 'detail', kind: 'text' as const },
  { table: 'memory_profiles', column: 'profile', kind: 'json' as const },
  // 图片识别结果：内容属于聊天证据的衍生描述，同样按敏感正文加密。
  { table: 'media_vision_cache', column: 'summary', kind: 'text' as const },
]

type Row = { id: string; value: unknown }

/** 旧版本数据库可能缺少后加的列；缺失时跳过该字段，避免整个迁移中止。 */
async function columnExists(table: string, column: string): Promise<boolean> {
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column],
  )
  return Number(result.rows[0]?.count ?? '0') > 0
}

async function selectBatch(table: string, column: string, afterId: string | null, limit: number): Promise<Row[]> {
  const result = afterId
    ? await pool.query<{ id: string; value: unknown }>(
        `SELECT id, ${column} AS value FROM ${table} WHERE id > $1::uuid ORDER BY id LIMIT $2`,
        [afterId, limit],
      )
    : await pool.query<{ id: string; value: unknown }>(
        `SELECT id, ${column} AS value FROM ${table} ORDER BY id LIMIT $1`,
        [limit],
      )
  return result.rows
}

function hashOf(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  return createHash('sha256').update(text ?? '').digest('hex')
}

function snapshotDir(): string {
  return path.join(config.dataDir, 'backups')
}

function snapshotPath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return path.join(snapshotDir(), `encryption-snapshot-${stamp}.json.gz${process.platform === 'win32' ? '.dpapi' : ''}`)
}

async function createSnapshot(): Promise<string> {
  const payload: Record<string, Array<{ id: string; content: unknown }>> = {}
  for (const item of TABLES) {
    const rows: Array<{ id: string; content: unknown }> = []
    let cursor: string | null = null
    for (;;) {
      const batch = await selectBatch(item.table, item.column, cursor, 1000)
      if (batch.length === 0) break
      for (const row of batch) {
        const content = item.kind === 'text' ? decryptText(row.value as string | null) : decryptJson(row.value)
        rows.push({ id: row.id, content })
      }
      cursor = batch[batch.length - 1]?.id ?? null
      if (batch.length < 1000) break
    }
    // 同一张表有多个加密列时必须按「表.列」分别保存，否则后一列会覆盖前一列。
    payload[`${item.table}.${item.column}`] = rows
  }
  const json = JSON.stringify({ schemaVersion: 2, createdAt: new Date().toISOString(), tables: payload })
  const gz = gzipSync(Buffer.from(json, 'utf8'))
  const target = snapshotPath()
  fs.mkdirSync(snapshotDir(), { recursive: true })
  if (process.platform === 'win32') {
    const protectedBytes = protectBuffer(gz)
    if (!protectedBytes) throw new Error('DPAPI 不可用，无法创建加密快照')
    fs.writeFileSync(target, protectedBytes, { mode: 0o600 })
  } else {
    fs.writeFileSync(target, gz, { mode: 0o600 })
  }
  return target
}

async function restoreSnapshot(file: string): Promise<void> {
  if (!fs.existsSync(file)) throw new Error('快照文件不存在')
  const raw = fs.readFileSync(file)
  const gz = process.platform === 'win32' ? unprotectBuffer(raw) : raw
  if (!gz) throw new Error('DPAPI 还原失败：快照可能属于其他 Windows 用户')
  const payload = JSON.parse(gunzipSync(gz).toString('utf8')) as {
    tables: Record<string, Array<{ id: string; content: unknown }>>
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const item of TABLES) {
      const rows = payload.tables[`${item.table}.${item.column}`] ?? []
      for (const row of rows) {
        const value =
          item.kind === 'text'
            ? (row.content as string | null)
            : row.content === null
              ? null
              : JSON.stringify(row.content)
        await client.query(`UPDATE ${item.table} SET ${item.column} = $1::${item.kind === 'json' ? 'jsonb' : 'text'} WHERE id = $2`, [value, row.id])
      }
      console.log(`[restore] ${item.table}.${item.column}: ${rows.length} 行已还原为快照内容`)
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

interface Stats {
  total: number
  encrypted: number
  plain: number
  empty: number
  undecryptable: number
  /** 密文中出现的密钥 id；用于确认清理旧密钥前没有残留旧密文。 */
  keyIds: string[]
}

async function scanStats(item: (typeof TABLES)[number]): Promise<Stats> {
  const stats: Stats = { total: 0, encrypted: 0, plain: 0, empty: 0, undecryptable: 0, keyIds: [] }
  const keyIds = new Set<string>()
  let cursor: string | null = null
  for (;;) {
    const batch = await selectBatch(item.table, item.column, cursor, 1000)
    if (batch.length === 0) break
    for (const row of batch) {
      stats.total += 1
      if (row.value === null || row.value === undefined) {
        stats.empty += 1
        continue
      }
      if (isEncryptedField(row.value)) {
        stats.encrypted += 1
        const value = row.value as string
        const rest = value.slice('enc:'.length)
        const index = rest.indexOf(':')
        if (index > 0) keyIds.add(rest.slice(0, index))
        const plain = item.kind === 'text' ? decryptText(value) : null
        if (plain === '[内容无法解密]') stats.undecryptable += 1
      } else if (item.kind === 'json' && typeof row.value === 'object') {
        stats.plain += 1
      } else {
        stats.plain += 1
      }
    }
    cursor = batch[batch.length - 1]?.id ?? null
    if (batch.length < 1000) break
  }
  stats.keyIds = [...keyIds]
  return stats
}

async function migrate(item: (typeof TABLES)[number], args: Args): Promise<{ converted: number; skipped: number; failed: number }> {
  let converted = 0
  let skipped = 0
  let failed = 0
  let cursor: string | null = null
  for (;;) {
    const batch = await selectBatch(item.table, item.column, cursor, args.batch)
    if (batch.length === 0) break
    const samples: Array<{ id: string; plainHash: string; stored: unknown }> = []
    for (const row of batch) {
      const raw = row.value
      const alreadyEncrypted = isEncryptedField(raw)
      const isActiveKey = alreadyEncrypted && (raw as string).startsWith(`enc:${currentKeyId()}:`)
      if (alreadyEncrypted && !args.rotate) {
        skipped += 1
        continue
      }
      if (alreadyEncrypted && args.rotate && isActiveKey) {
        skipped += 1
        continue
      }
      if (raw === null || raw === undefined) {
        skipped += 1
        continue
      }
      const plain = alreadyEncrypted ? decryptText(raw as string) : raw
      if (plain === '[内容无法解密]') {
        failed += 1
        continue
      }
      let stored: string | null
      if (item.kind === 'text') {
        stored = encryptText(plain as string)
      } else {
        const jsonValue = alreadyEncrypted ? JSON.parse(plain as string) : raw
        stored = encryptJson(jsonValue)
      }
      if (!stored) {
        skipped += 1
        continue
      }
      if (args.dryRun) {
        converted += 1
        continue
      }
      await pool.query(
        `UPDATE ${item.table} SET ${item.column} = $1::${item.kind === 'json' ? 'jsonb' : 'text'} WHERE id = $2`,
        [stored, row.id],
      )
      converted += 1
      if (samples.length < 3) {
        const plainHash = createHash('sha256').update(String(plain)).digest('hex')
        samples.push({ id: row.id, plainHash, stored })
      }
    }
    // 每批抽样回读：确认写入后仍可解密且内容一致。
    for (const sample of samples) {
      const check = await pool.query<{ value: unknown }>(
        `SELECT ${item.column} AS value FROM ${item.table} WHERE id = $1`,
        [sample.id],
      )
      const stored = check.rows[0]?.value
      const text = item.kind === 'text' ? decryptText(stored as string) : null
      if (item.kind === 'text' && hashOf(text) !== sample.plainHash) failed += 1
      if (item.kind === 'json' && decryptJson(stored) === null) failed += 1
    }
    cursor = batch[batch.length - 1]?.id ?? null
    if (batch.length < args.batch) break
  }
  return { converted, skipped, failed }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (!isFieldEncryptionEnabled()) {
    throw new Error('字段加密未启用：请在本地模式（RELATION_LOCAL_MODE=true）或显式设置 RELATION_FIELD_ENCRYPTION=true 后重试')
  }
  if (!selfTest()) throw new Error('数据密钥自检失败，已中止')
  console.log(`[data-crypto] 密钥文件：${keyFilePathForAudit()}（内容不输出）；当前密钥：${currentKeyId()}`)

  const fields: typeof TABLES = []
  for (const item of TABLES) {
    if (await columnExists(item.table, item.column)) fields.push(item)
    else console.log(`[skip] ${item.table}.${item.column} 不存在，已跳过`)
  }
  TABLES.splice(0, TABLES.length, ...fields)

  if (args.restoreSnapshot) {
    await restoreSnapshot(args.restoreSnapshot)
    return
  }

  if (args.rotate) {
    const { previous, active } = rotateDataKey()
    console.log(`[rotate] 新密钥 ${active} 已生效，旧密钥 ${previous} 保留用于解密历史数据`)
  }

  if (args.verify) {
    for (const item of TABLES) {
      const stats = await scanStats(item)
      console.log(
        `[verify] ${item.table}.${item.column}: 总数 ${stats.total}，已加密 ${stats.encrypted}，明文 ${stats.plain}，空 ${stats.empty}，无法解密 ${stats.undecryptable}`,
      )
      if (stats.undecryptable > 0) process.exitCode = 2
    }
    return
  }

  let snapshot: string | null = null
  if (args.snapshot && !args.dryRun) {
    snapshot = await createSnapshot()
    console.log(`[snapshot] 已创建 DPAPI 加密快照：${path.basename(snapshot)}`)
  }

  for (const item of TABLES) {
    const before = await scanStats(item)
    const result = await migrate(item, args)
    const after = args.dryRun ? before : await scanStats(item)
    console.log(
      `[migrate] ${item.table}.${item.column}: 转换 ${result.converted}，跳过 ${result.skipped}，失败 ${result.failed}；加密后 ${after.encrypted}/${after.total}`,
    )
    if (result.failed > 0) process.exitCode = 3
  }

  if (args.prune) {
    let leftover = 0
    let foreignKey = 0
    const active = currentKeyId()
    for (const item of TABLES) {
      const stats = await scanStats(item)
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
