import { z } from 'zod'
import { version as APP_VERSION } from '../../../package.json'

import { AppError, errorCodes, isAppError } from '@/lib/errors'
import { logger } from '@/lib/logging/logger'
import { openDatabase, relationDb } from '@/lib/db'
import { RELATION_DB_NAME, RelationDatabase, SCHEMA_VERSION } from '@/lib/db/schema'
import type { JobRow } from '@/lib/db/schema'
import { createJob, finishJob, updateJob } from '@/lib/db/jobs'
import {
  ENVELOPE_VERSION,
  base64ToBytes,
  bytesToBase64,
  decryptJson,
  deriveKek,
  encryptJson,
  randomId,
  recordAad,
  sha256Hex,
  utf8,
  type CipherRecord,
} from '@/lib/vault/crypto'
import { createContactKey, loadContactKey, requireSession } from '@/lib/vault/keys'

/**
 * RABK v1 加密备份。
 *
 * - 头部明文，只包含格式版本、KDF 参数、chunk 数与时间；
 * - manifest 与每个 chunk 都用独立盐派生的 backupKey 加密；
 * - 每个 chunk 密文的 SHA-256 写入 manifest，manifest 本身也被认证；
 * - API Key 存放在独立数据库，从不进入备份。
 */

const MANIFEST_AAD = utf8('RABK|manifest|1')
const CHUNK_AAD = (index: number): Uint8Array<ArrayBuffer> => utf8(`RABK|chunk|${index}|1`)
const CHUNK_SIZE = 256

export const BACKUP_STORES = [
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
] as const

export type BackupStoreName = (typeof BACKUP_STORES)[number]

type ContactScopedStore = Exclude<
  BackupStoreName,
  'contacts' | 'evidence' | 'usageLogs' | 'reportSnapshots'
>

/** 带 contactId 的业务表；contacts / evidence / usageLogs / reportSnapshots 需要单独处理。 */
const contactScopedStores: ContactScopedStore[] = [
  'conversations',
  'participants',
  'messages',
  'importJobs',
  'reports',
  'personas',
  'personaMemories',
  'advisorSessions',
  'advisorMessages',
  'simulationSessions',
  'simulationMessages',
]

function isBackupStore(value: string): value is BackupStoreName {
  return (BACKUP_STORES as readonly string[]).includes(value)
}

export type BackupRow = Record<string, unknown> & { id: string; contactId?: string }

interface ExportedRecord {
  store: BackupStoreName
  record: Record<string, unknown>
  plain?: unknown
}

const kdfSchema = z.object({
  id: z.literal('PBKDF2-SHA256'),
  iterations: z.number().int().min(1).max(2_000_000),
  salt: z.string().min(1),
})

const headerSchema = z.object({
  magic: z.literal('RABK'),
  formatVersion: z.literal(1),
  schemaVersion: z.number().int().positive(),
  appVersion: z.string().min(1).max(40),
  createdAt: z.number().int().positive(),
  dbId: z.string().min(1).max(120),
  kdf: kdfSchema,
  chunkCount: z.number().int().min(0).max(100_000),
})

const chunkSchema = z.object({
  iv: z.string().min(1),
  ct: z.string().min(1),
  hash: z.string().min(1),
  count: z.number().int().min(0).max(CHUNK_SIZE),
})

const rabkFileSchema = z.object({
  header: headerSchema,
  manifest: z.object({
    iv: z.string().min(1),
    ct: z.string().min(1),
    hash: z.string().min(1),
  }),
  chunks: z.array(chunkSchema).max(100_000),
})

type RabkFile = z.infer<typeof rabkFileSchema>

interface RabkManifest {
  entityCounts: Record<string, number>
  chunkHashes: string[]
  totalBytes: number
  sourceDbId: string
  createdAt: number
}

const exportedRecordSchema = z.object({
  store: z.string(),
  record: z.record(z.string(), z.unknown()),
  plain: z.unknown().optional(),
})

const chunkPayloadSchema = z.object({
  records: z.array(exportedRecordSchema).max(CHUNK_SIZE),
})

const manifestSchema = z.object({
  entityCounts: z.record(z.string(), z.number().int().nonnegative()),
  chunkHashes: z.array(z.string()),
  totalBytes: z.number().int().nonnegative(),
  sourceDbId: z.string(),
  createdAt: z.number().int().positive(),
})

export interface BackupPreview {
  createdAt: number
  schemaVersion: number
  appVersion: string
  entityCounts: Record<string, number>
  totalRecords: number
  contacts: Array<{ id: string; displayName: string }>
}

export interface BackupExportOptions {
  password: string
  /** 只导出指定联系人；不传则全量。 */
  contactIds?: string[]
}

export interface BackupRestoreOptions {
  content: string
  password: string
  mode: 'merge' | 'replace'
}

export interface RestoreResult {
  mode: 'merge' | 'replace'
  entityCounts: Record<string, number>
  totalRecords: number
  contacts: number
}

function backupAad(kind: 'manifest' | 'chunk', index = 0): Uint8Array<ArrayBuffer> {
  return kind === 'manifest' ? MANIFEST_AAD : CHUNK_AAD(index)
}

function nowStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
}

async function getOrCreateDbId(): Promise<string> {
  const db = await openDatabase()
  const record = await db.settings.get('dbId')
  if (typeof record?.value === 'string') return record.value
  const id = randomId()
  await db.settings.put({ key: 'dbId', value: id, updatedAt: Date.now() })
  return id
}

async function collectRecords(contactIds?: string[]): Promise<ExportedRecord[]> {
  const db = await openDatabase()
  const scope = contactIds ? new Set(contactIds) : null
  const result: ExportedRecord[] = []

  const contacts = await db.contacts.toArray()
  for (const row of contacts) {
    if (scope && !scope.has(row.id)) continue
    result.push(await exportRow('contacts', row as unknown as BackupRow))
  }

  for (const store of contactScopedStores) {
    const table = db.table<BackupRow, string>(store)
    const rows = await table.toArray()
    for (const row of rows) {
      if (scope && (!row.contactId || !scope.has(row.contactId))) continue
      result.push(await exportRow(store, row))
    }
  }

  const snapshots = (await db.reportSnapshots.toArray()) as unknown as BackupRow[]
  for (const row of snapshots) {
    if (scope && (!row.contactId || !scope.has(row.contactId))) continue
    result.push({ store: 'reportSnapshots', record: { ...row } })
  }

  const reportIds = new Set(
    result.filter((item) => item.store === 'reports').map((item) => String(item.record.id)),
  )
  const evidence = (await db.evidence.toArray()) as unknown as BackupRow[]
  for (const row of evidence) {
    if (scope && !reportIds.has(String(row.reportId))) continue
    result.push({ store: 'evidence', record: { ...row } })
  }

  if (!scope) {
    const logs = (await db.usageLogs.toArray()) as unknown as BackupRow[]
    for (const row of logs) {
      result.push({ store: 'usageLogs', record: { ...row } })
    }
  }

  return result
}

async function exportRow(store: BackupStoreName, row: BackupRow): Promise<ExportedRecord> {
  const { enc, ...metadata } = row
  if (!enc) {
    return { store, record: metadata }
  }

  const tenant = store === 'contacts' ? row.id : row.contactId
  if (!tenant) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: `记录 ${row.id} 缺少 tenant，无法导出`,
    })
  }
  const key = await loadContactKey(tenant)
  const cipher = enc as CipherRecord
  const plain = await decryptJson<unknown>(
    key,
    cipher,
    recordAad(store, row.id, tenant, cipher.ev, cipher.kv),
  )
  return { store, record: metadata, plain }
}

export async function createBackup(
  options: BackupExportOptions,
): Promise<{ fileName: string; content: string; preview: BackupPreview }> {
  requireSession()
  const dbId = await getOrCreateDbId()
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iterations = 600_000
  const backupKey = await deriveKek(options.password, salt, iterations)
  const records = await collectRecords(options.contactIds)

  const entityCounts: Record<string, number> = {}
  for (const item of records) {
    entityCounts[item.store] = (entityCounts[item.store] ?? 0) + 1
  }

  const chunks: RabkFile['chunks'] = []
  const chunkHashes: string[] = []
  let totalBytes = 0
  for (let start = 0; start < records.length; start += CHUNK_SIZE) {
    const slice = records.slice(start, start + CHUNK_SIZE)
    const index = chunks.length
    const cipher = await encryptJson(backupKey, { records: slice }, backupAad('chunk', index), 1)
    const ctBytes = new Uint8Array(cipher.ct)
    const hash = await sha256Hex(ctBytes)
    chunks.push({
      iv: bytesToBase64(cipher.iv),
      ct: bytesToBase64(ctBytes),
      hash,
      count: slice.length,
    })
    chunkHashes.push(hash)
    totalBytes += ctBytes.byteLength
  }

  const manifest: RabkManifest = {
    entityCounts,
    chunkHashes,
    totalBytes,
    sourceDbId: dbId,
    createdAt: Date.now(),
  }
  const manifestCipher = await encryptJson(backupKey, manifest, backupAad('manifest'), 1)
  const manifestBytes = new Uint8Array(manifestCipher.ct)

  const file: RabkFile = {
    header: {
      magic: 'RABK',
      formatVersion: 1,
      schemaVersion: SCHEMA_VERSION,
      appVersion: APP_VERSION,
      createdAt: manifest.createdAt,
      dbId,
      kdf: { id: 'PBKDF2-SHA256', iterations, salt: bytesToBase64(salt) },
      chunkCount: chunks.length,
    },
    manifest: {
      iv: bytesToBase64(manifestCipher.iv),
      ct: bytesToBase64(manifestBytes),
      hash: await sha256Hex(manifestBytes),
    },
    chunks,
  }

  const preview: BackupPreview = {
    createdAt: manifest.createdAt,
    schemaVersion: SCHEMA_VERSION,
    appVersion: APP_VERSION,
    entityCounts,
    totalRecords: records.length,
    contacts: records
      .filter((item) => item.store === 'contacts')
      .map((item) => ({
        id: String(item.record.id),
        displayName:
          typeof item.plain === 'object' && item.plain && 'displayName' in item.plain
            ? String(item.plain.displayName)
            : '（未命名联系人）',
      })),
  }

  logger.info('backup_created', { records: records.length, chunks: chunks.length })
  return {
    fileName: `relation-ai-backup-${nowStamp()}.rabk.json`,
    content: JSON.stringify(file),
    preview,
  }
}

interface OpenedBackup {
  file: RabkFile
  manifest: RabkManifest
  records: ExportedRecord[]
}

async function openBackup(content: string, password: string): Promise<OpenedBackup> {
  let raw: unknown
  try {
    raw = JSON.parse(content)
  } catch (error) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份文件不是合法 JSON',
      cause: error,
    })
  }

  const parsed = rabkFileSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份文件结构无效或被截断',
    })
  }
  const file = parsed.data

  const backupKey = await deriveKek(
    password,
    base64ToBytes(file.header.kdf.salt),
    file.header.kdf.iterations,
  )

  const manifestBytes = base64ToBytes(file.manifest.ct)
  if ((await sha256Hex(manifestBytes)) !== file.manifest.hash) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份 manifest 完整性校验失败',
    })
  }

  let manifest: RabkManifest
  try {
    manifest = manifestSchema.parse(
      await decryptJson<unknown>(
        backupKey,
        {
          ev: ENVELOPE_VERSION,
          kv: 1,
          iv: base64ToBytes(file.manifest.iv),
          ct: manifestBytes.buffer,
        },
        backupAad('manifest'),
      ),
    )
  } catch (error) {
    if (isAppError(error) && error.code === errorCodes.backupInvalid) throw error
    throw new AppError({
      code: errorCodes.backupDecryptFailed,
      message: '备份密码错误或 manifest 已损坏',
      cause: error,
    })
  }

  if (file.chunks.length !== file.header.chunkCount) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份 chunk 数量与头部不一致',
    })
  }
  if (manifest.chunkHashes.length !== file.chunks.length) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份 manifest 与 chunk 数量不一致',
    })
  }
  if (file.header.schemaVersion > SCHEMA_VERSION) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份来自更高版本的应用，请先升级',
    })
  }

  const records: ExportedRecord[] = []
  for (const [index, chunk] of file.chunks.entries()) {
    const ctBytes = base64ToBytes(chunk.ct)
    const hash = await sha256Hex(ctBytes)
    if (hash !== chunk.hash || hash !== manifest.chunkHashes[index]) {
      throw new AppError({
        code: errorCodes.backupInvalid,
        message: `备份第 ${index + 1} 个数据块校验失败`,
      })
    }

    let payload: z.infer<typeof chunkPayloadSchema>
    try {
      payload = chunkPayloadSchema.parse(
        await decryptJson<unknown>(
          backupKey,
          { ev: ENVELOPE_VERSION, kv: 1, iv: base64ToBytes(chunk.iv), ct: ctBytes.buffer },
          backupAad('chunk', index),
        ),
      )
    } catch (error) {
      throw new AppError({
        code: errorCodes.backupDecryptFailed,
        message: `备份第 ${index + 1} 个数据块无法解密`,
        cause: error,
      })
    }

    if (payload.records.length !== chunk.count) {
      throw new AppError({
        code: errorCodes.backupInvalid,
        message: '备份数据块记录数与头部不一致',
      })
    }
    for (const item of payload.records) {
      if (!isBackupStore(item.store) || typeof item.record.id !== 'string') {
        throw new AppError({
          code: errorCodes.backupInvalid,
          message: '备份包含未知实体或缺少主键',
        })
      }
      records.push({
        store: item.store,
        record: item.record,
        plain: item.plain,
      })
    }
  }

  const actualCounts: Record<string, number> = {}
  for (const item of records) {
    actualCounts[item.store] = (actualCounts[item.store] ?? 0) + 1
  }
  for (const [store, count] of Object.entries(manifest.entityCounts)) {
    if ((actualCounts[store] ?? 0) !== count) {
      throw new AppError({
        code: errorCodes.backupInvalid,
        message: `备份实体计数不一致：${store}`,
      })
    }
  }

  return { file, manifest, records }
}

export async function inspectBackup(content: string, password: string): Promise<BackupPreview> {
  const opened = await openBackup(content, password)
  const contacts = opened.records
    .filter((item) => item.store === 'contacts')
    .map((item) => ({
      id: String(item.record.id),
      displayName:
        typeof item.plain === 'object' && item.plain && 'displayName' in item.plain
          ? String(item.plain.displayName)
          : '（未命名联系人）',
    }))
  return {
    createdAt: opened.manifest.createdAt,
    schemaVersion: opened.file.header.schemaVersion,
    appVersion: opened.file.header.appVersion,
    entityCounts: opened.manifest.entityCounts,
    totalRecords: opened.records.length,
    contacts,
  }
}

function groupByStore(
  rows: Array<{ store: BackupStoreName; row: BackupRow }>,
): Map<BackupStoreName, BackupRow[]> {
  const map = new Map<BackupStoreName, BackupRow[]>()
  for (const item of rows) {
    const list = map.get(item.store) ?? []
    list.push(item.row)
    map.set(item.store, list)
  }
  return map
}

async function prepareRows(records: ExportedRecord[]): Promise<{
  rows: Array<{ store: BackupStoreName; row: BackupRow }>
  contactIds: Set<string>
}> {
  const session = requireSession()
  const contactIds = new Set<string>()
  for (const item of records) {
    const contactId = item.record.contactId
    if (typeof contactId === 'string') contactIds.add(contactId)
    const recordId = item.record.id
    if (typeof recordId !== 'string') {
      throw new AppError({ code: errorCodes.backupInvalid, message: '记录缺少主键' })
    }
    if (item.store === 'contacts') contactIds.add(recordId)
  }

  const db = await openDatabase()
  for (const contactId of contactIds) {
    const exists = await db.contacts.get(contactId)
    const inBackup = records.some(
      (item) => item.store === 'contacts' && item.record.id === contactId,
    )
    if (!exists && !inBackup) {
      throw new AppError({
        code: errorCodes.backupInvalid,
        message: '备份缺少联系人主体，无法恢复关联数据',
      })
    }
    if (!(await db.contactKeys.get(contactId))) {
      await createContactKey(contactId)
    }
  }

  const rows: Array<{ store: BackupStoreName; row: BackupRow }> = []
  for (const item of records) {
    const row = { ...item.record } as BackupRow
    if (item.plain !== undefined) {
      const recordId = item.record.id
      const tenant = item.store === 'contacts' ? recordId : item.record.contactId
      if (typeof recordId !== 'string' || typeof tenant !== 'string' || !tenant) {
        throw new AppError({
          code: errorCodes.backupInvalid,
          message: '加密实体缺少主键或 tenant',
        })
      }
      const key = await loadContactKey(tenant)
      row.enc = await encryptJson(
        key,
        item.plain,
        recordAad(item.store, recordId, tenant, ENVELOPE_VERSION, session.keyVersion),
        session.keyVersion,
      )
    }
    rows.push({ store: item.store, row })
  }
  return { rows, contactIds }
}

async function verifyShadow(
  shadow: RelationDatabase,
  expected: Map<BackupStoreName, BackupRow[]>,
): Promise<void> {
  for (const [store, rows] of expected) {
    const count = await shadow.table(store).count()
    if (count !== rows.length) {
      throw new AppError({
        code: errorCodes.backupInvalid,
        message: `影子库校验失败：${store} 数量不一致`,
      })
    }
  }

  const firstContact = (await shadow.contacts.toArray())[0]
  if (firstContact) {
    const key = await loadContactKey(firstContact.id)
    await decryptJson(
      key,
      firstContact.enc,
      recordAad(
        'contacts',
        firstContact.id,
        firstContact.id,
        firstContact.enc.ev,
        firstContact.enc.kv,
      ),
    )
  }
}

async function recalculateStats(contactIds: Set<string>): Promise<void> {
  const db = await openDatabase()
  for (const contactId of contactIds) {
    const contact = await db.contacts.get(contactId)
    if (!contact) continue
    const conversations = await db.conversations.where('contactId').equals(contactId).toArray()
    const messages = await db.messages.where('contactId').equals(contactId).toArray()
    const timestamps = messages
      .map((row) => row.timestamp)
      .filter((value): value is number => value !== null)
    await db.contacts.put({
      ...contact,
      stats: {
        conversations: conversations.length,
        messages: messages.length,
        firstAt: timestamps.length ? Math.min(...timestamps) : null,
        lastAt: timestamps.length ? Math.max(...timestamps) : null,
      },
      updatedAt: Date.now(),
    })
  }
}

export async function restoreBackup(options: BackupRestoreOptions): Promise<RestoreResult> {
  requireSession()
  const opened = await openBackup(options.content, options.password)
  const { rows, contactIds } = await prepareRows(opened.records)
  const grouped = groupByStore(rows)
  const shadowName = `relation-ai-restore-${Date.now()}`
  const shadow = new RelationDatabase(shadowName)
  let job: JobRow | null = null

  try {
    await shadow.open()
    for (const [store, storeRows] of grouped) {
      const table = shadow.table<BackupRow, string>(store)
      await table.bulkPut(storeRows)
    }
    await verifyShadow(shadow, grouped)

    job = await createJob('restore', { total: rows.length, phase: 'apply' })
    const db = relationDb()
    const reportIds = (grouped.get('reports') ?? []).map((row) => row.id)

    await db.transaction(
      'rw',
      [
        db.contacts,
        db.conversations,
        db.participants,
        db.messages,
        db.importJobs,
        db.reports,
        db.reportSnapshots,
        db.evidence,
        db.personas,
        db.personaMemories,
        db.advisorSessions,
        db.advisorMessages,
        db.simulationSessions,
        db.simulationMessages,
        db.usageLogs,
      ],
      async () => {
        if (options.mode === 'replace' && contactIds.size > 0) {
          const ids = [...contactIds]
          await db.contacts.bulkDelete(ids)
          for (const store of contactScopedStores) {
            const table = db.table<BackupRow, string>(store)
            await table.where('contactId').anyOf(ids).delete()
          }
          await db.reportSnapshots.where('contactId').anyOf(ids).delete()
          if (reportIds.length) {
            await db.evidence.where('reportId').anyOf(reportIds).delete()
          }
        }

        for (const [store, storeRows] of grouped) {
          const table = db.table<BackupRow, string>(store)
          await table.bulkPut(storeRows)
        }
      },
    )

    await updateJob(job.id, {
      progress: { current: rows.length, total: rows.length, phase: 'verify' },
    })
    await recalculateStats(contactIds)
    await finishJob(job.id, 'done', { checkpoint: 'complete' })
    logger.info('backup_restored', { mode: options.mode, records: rows.length })

    return {
      mode: options.mode,
      entityCounts: opened.manifest.entityCounts,
      totalRecords: rows.length,
      contacts: contactIds.size,
    }
  } catch (error) {
    if (job) await finishJob(job.id, 'failed', { errorCode: errorCodes.backupInvalid })
    throw error
  } finally {
    shadow.close()
    await shadow.delete()
  }
}

/** 备份文件默认扩展名。 */
export const BACKUP_FILE_HINT = `${RELATION_DB_NAME}-backup.rabk.json`
