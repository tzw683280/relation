import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { gzipSync, gunzipSync } from 'node:zlib'

import { config } from '../config.js'
import { pool } from '../db/pool.js'
import {
  currentKeyId,
  dataKeyFileExists,
  decryptJson,
  decryptText,
  encryptJson,
  encryptText,
  isEncryptedField,
  isFieldEncryptionEnabled,
  protectBuffer,
  selfTest,
  unprotectBuffer,
} from './data-crypto.js'
import { logger, redactText } from './logger.js'
import { addStartupWarning } from './startup-status.js'

/**
 * 敏感字段加密迁移：消息正文、报告正文、分析缓存、顾问对话、待办、风格与记忆。
 * 启动时自动把历史明文转为密文；命令行工具复用同一套字段清单与写入逻辑。
 * 不删除业务行，不改表结构，可重复执行。
 */

export interface EncryptedField {
  table: string
  column: string
  kind: 'text' | 'json'
  idColumn: string
}

export const ENCRYPTED_FIELDS: EncryptedField[] = [
  { table: 'messages', column: 'content', kind: 'text', idColumn: 'id' },
  { table: 'relationship_reports', column: 'content', kind: 'json', idColumn: 'id' },
  { table: 'archive_stages', column: 'report_content', kind: 'json', idColumn: 'id' },
  { table: 'analysis_sessions', column: 'messages', kind: 'json', idColumn: 'id' },
  { table: 'analysis_sessions', column: 'memory', kind: 'json', idColumn: 'id' },
  { table: 'analysis_sessions', column: 'report_draft', kind: 'json', idColumn: 'id' },
  { table: 'analysis_sessions', column: 'requests', kind: 'json', idColumn: 'id' },
  { table: 'analysis_sessions', column: 'last_error', kind: 'json', idColumn: 'id' },
  { table: 'analysis_sessions', column: 'focus', kind: 'json', idColumn: 'id' },
  { table: 'analysis_results', column: 'result', kind: 'json', idColumn: 'call_id' },
  { table: 'advisor_consultations', column: 'title', kind: 'text', idColumn: 'id' },
  { table: 'advisor_consultations', column: 'problem', kind: 'text', idColumn: 'id' },
  { table: 'advisor_consultations', column: 'other_message', kind: 'text', idColumn: 'id' },
  { table: 'advisor_consultations', column: 'intent', kind: 'text', idColumn: 'id' },
  { table: 'advisor_consultations', column: 'messages', kind: 'json', idColumn: 'id' },
  { table: 'todos', column: 'title', kind: 'text', idColumn: 'id' },
  { table: 'todos', column: 'description', kind: 'text', idColumn: 'id' },
  { table: 'todos', column: 'note', kind: 'text', idColumn: 'id' },
  { table: 'todo_scan_candidates', column: 'title', kind: 'text', idColumn: 'id' },
  { table: 'todo_scan_candidates', column: 'description', kind: 'text', idColumn: 'id' },
  { table: 'contact_styles', column: 'profile', kind: 'json', idColumn: 'id' },
  { table: 'contact_style_versions', column: 'profile', kind: 'json', idColumn: 'id' },
  { table: 'contact_legacy_styles', column: 'profile', kind: 'json', idColumn: 'id' },
  { table: 'memory_entries', column: 'content', kind: 'text', idColumn: 'id' },
  { table: 'memory_entries', column: 'detail', kind: 'text', idColumn: 'id' },
  { table: 'memory_versions', column: 'content', kind: 'text', idColumn: 'id' },
  { table: 'memory_versions', column: 'detail', kind: 'text', idColumn: 'id' },
  { table: 'memory_profiles', column: 'profile', kind: 'json', idColumn: 'id' },
  { table: 'media_vision_cache', column: 'summary', kind: 'text', idColumn: 'id' },
]

export interface FieldStats {
  total: number
  encrypted: number
  plain: number
  empty: number
  undecryptable: number
  keyIds: string[]
}

export interface MigrateCounts {
  converted: number
  skipped: number
  failed: number
}

export interface HistoricalEncryptResult {
  skipped: boolean
  reason?: string
  converted: number
  failed: number
  remainingPlain: number
  snapshot: string | null
}

interface Row {
  id: string
  value: unknown
}

const IDENT = /^[a-z_][a-z0-9_]*$/
const MAX_SNAPSHOTS = 5

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error('加密字段标识无效')
  return name
}

function hashOf(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  return createHash('sha256').update(text ?? '').digest('hex')
}

function jsonParam(value: unknown): string {
  return JSON.stringify(value)
}

function plaintextPredicate(item: EncryptedField): string {
  const column = ident(item.column)
  if (item.kind === 'text') {
    return `${column} IS NOT NULL AND ${column} NOT LIKE 'enc:%'`
  }
  return `${column} IS NOT NULL AND (
    jsonb_typeof(${column}) IN ('object', 'array', 'number', 'boolean')
    OR (jsonb_typeof(${column}) = 'string' AND (${column} #>> '{}') NOT LIKE 'enc:%')
  )`
}

function ciphertextPredicate(item: EncryptedField): string {
  const column = ident(item.column)
  if (item.kind === 'text') return `${column} LIKE 'enc:%'`
  return `jsonb_typeof(${column}) = 'string' AND (${column} #>> '{}') LIKE 'enc:%'`
}

export async function columnExists(table: string, column: string): Promise<boolean> {
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column],
  )
  return Number(result.rows[0]?.count ?? '0') > 0
}

export async function listAvailableFields(): Promise<EncryptedField[]> {
  const fields: EncryptedField[] = []
  for (const item of ENCRYPTED_FIELDS) {
    if (await columnExists(item.table, item.column)) fields.push(item)
  }
  return fields
}

async function selectBatch(
  item: EncryptedField,
  afterId: string | null,
  limit: number,
): Promise<Row[]> {
  const table = ident(item.table)
  const column = ident(item.column)
  const idColumn = ident(item.idColumn)
  const result = afterId
    ? await pool.query<Row>(
        `SELECT ${idColumn} AS id, ${column} AS value FROM ${table}
         WHERE ${idColumn} > $1::uuid ORDER BY ${idColumn} LIMIT $2`,
        [afterId, limit],
      )
    : await pool.query<Row>(
        `SELECT ${idColumn} AS id, ${column} AS value FROM ${table}
         ORDER BY ${idColumn} LIMIT $1`,
        [limit],
      )
  return result.rows
}

async function selectPlaintextBatch(item: EncryptedField, limit: number): Promise<Row[]> {
  const table = ident(item.table)
  const column = ident(item.column)
  const idColumn = ident(item.idColumn)
  const result = await pool.query<Row>(
    `SELECT ${idColumn} AS id, ${column} AS value FROM ${table}
     WHERE ${plaintextPredicate(item)}
     ORDER BY ${idColumn} LIMIT $1`,
    [limit],
  )
  return result.rows
}

export async function fieldHasMatch(item: EncryptedField, predicate: string): Promise<boolean> {
  const result = await pool.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ${ident(item.table)} WHERE ${predicate}) AS present`,
  )
  return result.rows[0]?.present === true
}

export async function hasAnyCiphertext(fields: EncryptedField[]): Promise<boolean> {
  for (const item of fields) {
    if (await fieldHasMatch(item, ciphertextPredicate(item))) return true
  }
  return false
}

export async function hasAnyPlaintext(fields: EncryptedField[]): Promise<boolean> {
  for (const item of fields) {
    if (await fieldHasMatch(item, plaintextPredicate(item))) return true
  }
  return false
}

export async function scanFieldStats(item: EncryptedField): Promise<FieldStats> {
  const stats: FieldStats = { total: 0, encrypted: 0, plain: 0, empty: 0, undecryptable: 0, keyIds: [] }
  const keyIds = new Set<string>()
  let cursor: string | null = null
  for (;;) {
    const batch = await selectBatch(item, cursor, 1000)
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
        if (item.kind === 'json' && decryptJson(value) === null && decryptText(value) === '[内容无法解密]') {
          stats.undecryptable += 1
        }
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

function snapshotDir(): string {
  return path.join(config.dataDir, 'backups')
}

function snapshotPath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return path.join(snapshotDir(), `encryption-snapshot-${stamp}.json.gz${process.platform === 'win32' ? '.dpapi' : ''}`)
}

function pruneEncryptionSnapshots(): void {
  const dir = snapshotDir()
  if (!fs.existsSync(dir)) return
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith('encryption-snapshot-'))
    .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  for (const file of files.slice(MAX_SNAPSHOTS)) {
    fs.unlinkSync(path.join(dir, file.name))
  }
}

export async function createEncryptionSnapshot(fields: EncryptedField[]): Promise<string> {
  const payload: Record<string, Array<{ id: string; content: unknown }>> = {}
  for (const item of fields) {
    const rows: Array<{ id: string; content: unknown }> = []
    let cursor: string | null = null
    for (;;) {
      const batch = await selectBatch(item, cursor, 1000)
      if (batch.length === 0) break
      for (const row of batch) {
        const content = item.kind === 'text' ? decryptText(row.value as string | null) : decryptJson(row.value)
        rows.push({ id: row.id, content })
      }
      cursor = batch[batch.length - 1]?.id ?? null
      if (batch.length < 1000) break
    }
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
  pruneEncryptionSnapshots()
  return target
}

export async function restoreEncryptionSnapshot(file: string, fields: EncryptedField[]): Promise<void> {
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
    for (const item of fields) {
      const rows = payload.tables[`${item.table}.${item.column}`] ?? []
      for (const row of rows) {
        const value =
          item.kind === 'text'
            ? (row.content as string | null)
            : row.content === null
              ? null
              : JSON.stringify(row.content)
        await client.query(
          `UPDATE ${ident(item.table)} SET ${ident(item.column)} = $1::${item.kind === 'json' ? 'jsonb' : 'text'}
           WHERE ${ident(item.idColumn)} = $2`,
          [value, row.id],
        )
      }
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

function encodeStored(item: EncryptedField, raw: unknown, alreadyEncrypted: boolean): string | null {
  if (item.kind === 'text') {
    const plain = alreadyEncrypted ? decryptText(raw as string) : (raw as string)
    if (plain === '[内容无法解密]') return null
    return encryptText(plain)
  }
  if (alreadyEncrypted) {
    const plain = decryptText(raw as string)
    if (plain === null || plain === '[内容无法解密]') return null
    return encryptJson(JSON.parse(plain) as unknown)
  }
  return encryptJson(raw)
}

async function writeEncrypted(
  item: EncryptedField,
  row: Row,
  stored: string,
): Promise<boolean> {
  const table = ident(item.table)
  const column = ident(item.column)
  const idColumn = ident(item.idColumn)
  if (item.kind === 'text') {
    const result = await pool.query(
      `UPDATE ${table} SET ${column} = $1
       WHERE ${idColumn} = $2 AND ${column} IS NOT DISTINCT FROM $3`,
      [stored, row.id, row.value],
    )
    return (result.rowCount ?? 0) > 0
  }
  const result = await pool.query(
    `UPDATE ${table} SET ${column} = $1::jsonb
     WHERE ${idColumn} = $2 AND ${column} IS NOT DISTINCT FROM $3::jsonb`,
    [stored, row.id, jsonParam(row.value)],
  )
  return (result.rowCount ?? 0) > 0
}

export async function migrateField(
  item: EncryptedField,
  options: { dryRun?: boolean; rotate?: boolean; batch?: number; plaintextOnly?: boolean },
): Promise<MigrateCounts> {
  const batchSize = options.batch ?? 200
  let converted = 0
  let skipped = 0
  let failed = 0
  let cursor: string | null = null
  let stalled = 0

  for (;;) {
    const batch: Row[] = options.plaintextOnly
      ? await selectPlaintextBatch(item, batchSize)
      : await selectBatch(item, cursor, batchSize)
    if (batch.length === 0) break
    const samples: Array<{ id: string; plainHash: string }> = []
    let convertedInBatch = 0
    for (const row of batch) {
      const raw = row.value
      const alreadyEncrypted = isEncryptedField(raw)
      const isActiveKey = alreadyEncrypted && (raw as string).startsWith(`enc:${currentKeyId()}:`)
      if (alreadyEncrypted && !options.rotate) {
        skipped += 1
        continue
      }
      if (alreadyEncrypted && options.rotate && isActiveKey) {
        skipped += 1
        continue
      }
      if (raw === null || raw === undefined) {
        skipped += 1
        continue
      }
      const stored = encodeStored(item, raw, alreadyEncrypted)
      if (!stored) {
        failed += 1
        continue
      }
      if (options.dryRun) {
        converted += 1
        convertedInBatch += 1
        continue
      }
      const written = await writeEncrypted(item, row, stored)
      if (!written) {
        skipped += 1
        continue
      }
      converted += 1
      convertedInBatch += 1
      if (samples.length < 3) {
        const plain =
          item.kind === 'text'
            ? alreadyEncrypted
              ? decryptText(raw as string)
              : raw
            : alreadyEncrypted
              ? decryptJson(raw)
              : raw
        samples.push({ id: row.id, plainHash: hashOf(plain) })
      }
    }
    for (const sample of samples) {
      const check = await pool.query<{ value: unknown }>(
        `SELECT ${ident(item.column)} AS value FROM ${ident(item.table)} WHERE ${ident(item.idColumn)} = $1`,
        [sample.id],
      )
      const stored = check.rows[0]?.value
      if (item.kind === 'text' && hashOf(decryptText(stored as string)) !== sample.plainHash) failed += 1
      if (item.kind === 'json' && decryptJson(stored) === null) failed += 1
    }
    if (options.plaintextOnly) {
      if (convertedInBatch === 0) {
        stalled += 1
        if (stalled >= 2) break
      } else {
        stalled = 0
      }
      continue
    }
    cursor = batch[batch.length - 1]?.id ?? null
    if (batch.length < batchSize) break
  }
  return { converted, skipped, failed }
}

async function countRemainingPlaintext(fields: EncryptedField[]): Promise<number> {
  let remaining = 0
  for (const item of fields) {
    const stats = await scanFieldStats(item)
    remaining += stats.plain
  }
  return remaining
}

/**
 * 本机启动后自动加密历史明文。
 * 先确认密钥可用，再做快照，然后按原值比对写入；失败不阻止服务继续提供已保存数据。
 */
export async function encryptHistoricalPlaintext(options?: {
  snapshot?: boolean
  batch?: number
}): Promise<HistoricalEncryptResult> {
  const empty: HistoricalEncryptResult = {
    skipped: true,
    converted: 0,
    failed: 0,
    remainingPlain: 0,
    snapshot: null,
  }
  if (!isFieldEncryptionEnabled()) return { ...empty, reason: 'disabled' }

  const fields = await listAvailableFields()
  if (!dataKeyFileExists() && (await hasAnyCiphertext(fields))) {
    addStartupWarning('本机数据密钥文件缺失，历史聊天内容暂时无法解密；原始数据已保留，请勿删除数据目录')
    return { ...empty, reason: 'missing-key' }
  }
  if (!selfTest()) {
    addStartupWarning('数据密钥自检失败，历史明文暂未加密；原始数据已保留')
    return { ...empty, reason: 'self-test-failed' }
  }
  if (!(await hasAnyPlaintext(fields))) {
    return { skipped: false, converted: 0, failed: 0, remainingPlain: 0, snapshot: null }
  }

  let snapshot: string | null = null
  if (options?.snapshot !== false) {
    snapshot = await createEncryptionSnapshot(fields)
  }

  let converted = 0
  let failed = 0
  for (const item of fields) {
    const result = await migrateField(item, {
      batch: options?.batch ?? 200,
      plaintextOnly: true,
    })
    converted += result.converted
    failed += result.failed
  }
  const remainingPlain = await countRemainingPlaintext(fields)
  if (failed > 0 || remainingPlain > 0) {
    addStartupWarning('部分历史聊天内容未能完成加密，原始数据已保留')
  }
  return {
    skipped: false,
    converted,
    failed,
    remainingPlain,
    snapshot: snapshot ? path.basename(snapshot) : null,
  }
}

export async function runStartupFieldEncryption(): Promise<void> {
  try {
    const result = await encryptHistoricalPlaintext()
    if (result.skipped && result.reason && result.reason !== 'disabled') {
      logger.warn('field_encryption_skipped', { reason: result.reason })
      return
    }
    if (result.converted > 0 || result.failed > 0 || result.remainingPlain > 0) {
      logger.info('field_encryption_migrated', {
        converted: result.converted,
        failed: result.failed,
        remainingPlain: result.remainingPlain,
        snapshot: result.snapshot,
      })
    }
  } catch (error) {
    logger.error('field_encryption_migrate_failed', {
      summary: error instanceof Error ? redactText(error.message).slice(0, 200) : 'unknown error',
    })
    addStartupWarning('历史明文加密未完成，原始数据已保留，可继续使用')
  }
}
