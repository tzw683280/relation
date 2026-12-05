import { z } from 'zod'

import { AppError, errorCodes } from '@/lib/errors'
import {
  base64ToBytes,
  bytesToBase64,
  decryptJson,
  deriveKek,
  encryptJson,
  randomBytes,
  sha256Hex,
  SALT_BYTES,
  utf8,
} from '@/lib/vault/crypto'

/**
 * 账号云端备份文件（RCBK v1）。
 *
 * - 使用独立备份密码（与登录密码无关）派生 AES-256-GCM 密钥；
 * - 头部明文只包含版本、KDF 参数与账号 ID；
 * - 负载整体认证加密，并额外记录密文 SHA-256 便于快速发现截断/篡改；
 * - 文件由浏览器生成和加密，密码不发送给服务器，也不会进入备份。
 */

const MAGIC = 'RCBK'
const FORMAT_VERSION = 1
const KDF_ITERATIONS = 600_000
const PAYLOAD_AAD = utf8('RCBK|payload|1')

const backupDataSchema = z.object({
  schemaVersion: z.number().int().positive(),
  generatedAt: z.string(),
  accountId: z.string().uuid(),
  tables: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
})

export type CloudBackupData = z.infer<typeof backupDataSchema>

const headerSchema = z.object({
  magic: z.literal(MAGIC),
  formatVersion: z.literal(FORMAT_VERSION),
  schemaVersion: z.number().int().positive(),
  createdAt: z.number().int().positive(),
  accountId: z.string().uuid(),
  kdf: z.object({
    id: z.literal('PBKDF2-SHA256'),
    iterations: z.number().int().min(100_000).max(2_000_000),
    salt: z.string().min(1),
  }),
  cipher: z.object({
    iv: z.string().min(1),
    ct: z.string().min(1),
    hash: z.string().min(1),
  }),
})

type BackupHeader = z.infer<typeof headerSchema>

export interface CloudBackupPreview {
  createdAt: number
  schemaVersion: number
  accountId: string
  totalRecords: number
  entityCounts: Record<string, number>
  contacts: Array<{ id: string; name: string }>
}

export interface OpenedCloudBackup {
  data: CloudBackupData
  preview: CloudBackupPreview
}

function summarize(data: CloudBackupData, createdAt: number): CloudBackupPreview {
  const entityCounts: Record<string, number> = {}
  let totalRecords = 0
  for (const [table, rows] of Object.entries(data.tables)) {
    if (rows.length === 0) continue
    entityCounts[table] = rows.length
    totalRecords += rows.length
  }
  const contacts = (data.tables.contacts ?? []).map((row) => ({
    id: typeof row.id === 'string' ? row.id : '',
    name:
      typeof row.display_name === 'string' && row.display_name.trim()
        ? row.display_name
        : '（未命名联系人）',
  }))
  return {
    createdAt,
    schemaVersion: data.schemaVersion,
    accountId: data.accountId,
    totalRecords,
    entityCounts,
    contacts,
  }
}

function nowStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
}

export function cloudBackupFileName(): string {
  return `relation-account-backup-${nowStamp()}.rcbk.json`
}

export async function encryptCloudBackup(
  data: CloudBackupData,
  password: string,
): Promise<string> {
  if (password.length < 8) {
    throw new AppError({ code: errorCodes.validationFailed, message: '备份密码至少 8 个字符' })
  }
  const salt = randomBytes(SALT_BYTES)
  const key = await deriveKek(password, salt, KDF_ITERATIONS)
  const cipher = await encryptJson(key, data, PAYLOAD_AAD, 1)
  const ctBytes = new Uint8Array(cipher.ct)
  const header: BackupHeader = {
    magic: MAGIC,
    formatVersion: FORMAT_VERSION,
    schemaVersion: data.schemaVersion,
    createdAt: Date.now(),
    accountId: data.accountId,
    kdf: {
      id: 'PBKDF2-SHA256',
      iterations: KDF_ITERATIONS,
      salt: bytesToBase64(salt),
    },
    cipher: {
      iv: bytesToBase64(cipher.iv),
      ct: bytesToBase64(ctBytes),
      hash: await sha256Hex(ctBytes),
    },
  }
  return JSON.stringify(header)
}

export async function decryptCloudBackup(
  content: string,
  password: string,
): Promise<OpenedCloudBackup> {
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

  const parsed = headerSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份文件结构无效、版本不受支持或已被截断',
    })
  }
  const header = parsed.data

  const ctBytes = base64ToBytes(header.cipher.ct)
  if ((await sha256Hex(ctBytes)) !== header.cipher.hash) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份密文校验失败，文件可能已损坏',
    })
  }

  const key = await deriveKek(
    password,
    base64ToBytes(header.kdf.salt),
    header.kdf.iterations,
  )
  let data: CloudBackupData
  try {
    const plain = await decryptJson<unknown>(
      key,
      { ev: 1, kv: 1, iv: base64ToBytes(header.cipher.iv), ct: ctBytes.buffer },
      PAYLOAD_AAD,
    )
    data = backupDataSchema.parse(plain)
  } catch (error) {
    throw new AppError({
      code: errorCodes.backupDecryptFailed,
      message: '备份密码错误，或备份内容已被篡改',
      cause: error,
    })
  }

  if (data.accountId !== header.accountId) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: '备份头部与内容中的账号不一致',
    })
  }

  return { data, preview: summarize(data, header.createdAt) }
}
