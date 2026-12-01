import { logger } from '@/lib/logging/logger'
import { openDatabase } from '@/lib/db'
import {
  AES_KEY_BYTES,
  importAesKey,
  importHmacKey,
  randomBytes,
} from '@/lib/vault/crypto'
import { clearSession, setSession } from '@/lib/vault/keys'

/**
 * 本地存储密钥（设备级）。
 *
 * 已取消「保险库密码」：首次使用自动生成本机密钥并以不可导出的 CryptoKey
 * 保存在浏览器 IndexedDB，同一设备再次打开自动就绪，不需要用户输入任何密码。
 * 它保护的是「离开应用后的静态数据」，不承诺抵御设备被完全控制的情况。
 */

const DEVICE_ROW_ID = 'device'

export interface VaultSummary {
  keyVersion: number
  contactKeyCount: number
  createdAt: number
  updatedAt: number
}

function summarise(row: { kv: number; createdAt: number; updatedAt: number }, contactKeyCount: number): VaultSummary {
  return {
    keyVersion: row.kv,
    contactKeyCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** 幂等：已有设备密钥则装载，否则生成并保存，然后建立内存会话。 */
export async function ensureVault(): Promise<VaultSummary> {
  const db = await openDatabase()
  let row = await db.deviceKeys.get(DEVICE_ROW_ID)

  if (!row) {
    const [dek, apiKey, hmac] = await Promise.all([
      importAesKey(randomBytes(AES_KEY_BYTES)),
      importAesKey(randomBytes(AES_KEY_BYTES)),
      importHmacKey(randomBytes(AES_KEY_BYTES)),
    ])
    row = {
      id: DEVICE_ROW_ID,
      kv: 1,
      dek,
      apiKey,
      hmac,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    await db.deviceKeys.put(row)
    logger.info('device_vault_created')
  }

  const now = Date.now()
  setSession({
    keyVersion: row.kv,
    dek: row.dek,
    apiKey: row.apiKey,
    hmac: row.hmac,
    contactKeys: new Map(),
    unlockedAt: now,
    lastActivityAt: now,
    abort: new AbortController(),
  })

  return summarise(row, await db.contactKeys.count())
}

export async function getVaultSummary(): Promise<VaultSummary | null> {
  const db = await openDatabase()
  const row = await db.deviceKeys.get(DEVICE_ROW_ID)
  if (!row) return null
  return summarise(row, await db.contactKeys.count())
}

/** 本地数据清空后：丢弃内存会话，交由下次 ensureVault 重新生成。 */
export function closeVaultSession(reason = 'data-cleared'): void {
  clearSession(reason)
}
