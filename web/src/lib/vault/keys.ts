import { AppError, errorCodes } from '@/lib/errors'
import { openDatabase } from '@/lib/db'
import {
  AES_KEY_BYTES,
  ENVELOPE_VERSION,
  decryptBytesRaw,
  encryptBytes,
  importAesKey,
  randomBytes,
  recordAad,
} from '@/lib/vault/crypto'

/**
 * 解锁后的内存会话。
 *
 * 只保存不可导出的 CryptoKey 引用；锁定即丢弃引用并中止在途任务。
 * 说明：JavaScript 无法可靠清零字符串/二进制内存，「锁定」降低暴露窗口，不等同内存取证级抹除。
 */
export interface VaultSession {
  keyVersion: number
  dek: CryptoKey
  /** API Key 子密钥（与内容密钥分离）。 */
  apiKey: CryptoKey
  /** 内容 HMAC 子密钥。 */
  hmac: CryptoKey
  contactKeys: Map<string, CryptoKey>
  unlockedAt: number
  lastActivityAt: number
  abort: AbortController
}

let current: VaultSession | null = null

export function getSession(): VaultSession | null {
  return current
}

export function setSession(session: VaultSession): void {
  current = session
}

export function requireSession(): VaultSession {
  if (!current) {
    throw new AppError({
      code: errorCodes.vaultLocked,
      message: '本地加密存储未就绪，无法访问加密数据',
    })
  }
  return current
}

export function touchSession(now = Date.now()): void {
  if (current) current.lastActivityAt = now
}

/** 锁定：中止在途任务并丢弃全部密钥与联系人子密钥引用。 */
export function clearSession(reason: string): void {
  if (current) {
    current.abort.abort(reason)
  }
  current = null
}

function contactKeyAad(contactId: string, kv: number): Uint8Array<ArrayBuffer> {
  return recordAad('contactKeys', contactId, contactId, ENVELOPE_VERSION, kv)
}

/** 为新联系人创建随机子密钥；子密钥由 DEK 包裹后保存，支持加密擦除。 */
export async function createContactKey(contactId: string): Promise<CryptoKey> {
  const session = requireSession()
  const raw = randomBytes(AES_KEY_BYTES)
  const key = await importAesKey(raw)
  const wrappedKey = await encryptBytes(
    session.dek,
    raw,
    contactKeyAad(contactId, session.keyVersion),
    session.keyVersion,
  )
  const db = await openDatabase()
  await db.contactKeys.put({
    id: contactId,
    kv: session.keyVersion,
    wrappedKey,
    createdAt: Date.now(),
  })
  session.contactKeys.set(contactId, key)
  return key
}

export async function loadContactKey(contactId: string): Promise<CryptoKey> {
  const session = requireSession()
  const cached = session.contactKeys.get(contactId)
  if (cached) return cached

  const db = await openDatabase()
  const row = await db.contactKeys.get(contactId)
  if (!row) {
    throw new AppError({
      code: errorCodes.cryptoFailed,
      message: '联系人子密钥不存在或已被加密擦除',
    })
  }
  const raw = await decryptBytesRaw(session.dek, row.wrappedKey, contactKeyAad(contactId, row.kv))
  const key = await importAesKey(raw)
  session.contactKeys.set(contactId, key)
  return key
}

/** 加密擦除：只删除子密钥，即使后续批量删除中断，残留密文也已不可解密。 */
export async function deleteContactKey(contactId: string): Promise<void> {
  const db = await openDatabase()
  await db.contactKeys.delete(contactId)
  current?.contactKeys.delete(contactId)
}

export function getHmacKey(): CryptoKey {
  return requireSession().hmac
}

export function getApiKeyKey(): CryptoKey {
  return requireSession().apiKey
}
