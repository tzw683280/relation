import { AppError, errorCodes } from '@/lib/errors'

/**
 * 本地敏感配置的最小加密存储。
 *
 * 设计取舍（刻意保持简单）：
 * - 设备主密钥由 Web Crypto 生成，且 extractable=false，只以 CryptoKey 形式存入 IndexedDB；
 * - 敏感内容用 AES-GCM 加密后再落库，避免明文持久化；
 * - 这不是「绝对安全」方案：设备被完全控制时仍可能被读取，UI 必须如实告知用户。
 */

const DB_NAME = 'relation_ai_secrets'
const DB_VERSION = 1
const DEVICE_KEY_STORE = 'deviceKeys'
const DEVICE_KEY_ID = 'device'
const IV_BYTES = 12

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(DEVICE_KEY_STORE)) {
        db.createObjectStore(DEVICE_KEY_STORE, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains('providerConfigs')) {
        db.createObjectStore('providerConfigs', { keyPath: 'providerId' })
      }
    }
    request.onsuccess = () => {
      resolve(request.result)
    }
    request.onerror = () => {
      reject(
        new AppError({
          code: errorCodes.storageUnavailable,
          message: '无法打开本地敏感配置数据库',
          cause: request.error,
        }),
      )
    }
  })

  return dbPromise
}

/** 共享同一个 IndexedDB 连接，避免各模块重复建库导致缺表。 */
export function openSecretDb(): Promise<IDBDatabase> {
  return openDb()
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result)
    }
    request.onerror = () => {
      reject(
        new AppError({
          code: errorCodes.storageUnavailable,
          message: '本地敏感配置读写失败',
          cause: request.error,
        }),
      )
    }
  })
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb()
  const transaction = db.transaction(storeName, mode)
  const result = await requestToPromise(action(transaction.objectStore(storeName)))
  return result
}

export interface EncryptedPayload {
  /** base64 编码的初始化向量。 */
  iv: string
  /** base64 编码的密文。 */
  data: string
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

async function getDeviceKey(): Promise<CryptoKey> {
  const record = await withStore<{ id: string; key: CryptoKey } | undefined>(
    DEVICE_KEY_STORE,
    'readonly',
    (store) => store.get(DEVICE_KEY_ID) as IDBRequest<{ id: string; key: CryptoKey } | undefined>,
  )
  if (record?.key) return record.key

  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ])
  await withStore(DEVICE_KEY_STORE, 'readwrite', (store) =>
    store.put({ id: DEVICE_KEY_ID, key, createdAt: new Date().toISOString() }),
  )
  return key
}

export async function encryptString(plain: string): Promise<EncryptedPayload> {
  try {
    const key = await getDeviceKey()
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
    const cipher = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(plain),
    )
    return { iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(cipher)) }
  } catch (error) {
    throw toCryptoError(error, '加密本地配置失败')
  }
}

export async function decryptString(payload: EncryptedPayload): Promise<string> {
  try {
    const key = await getDeviceKey()
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(payload.iv) },
      key,
      base64ToBytes(payload.data),
    )
    return new TextDecoder().decode(plain)
  } catch (error) {
    throw toCryptoError(error, '解密本地配置失败')
  }
}

function toCryptoError(error: unknown, message: string): AppError {
  if (error instanceof AppError) return error
  return new AppError({ code: errorCodes.cryptoFailed, message, cause: error })
}

/** 关闭共享连接，供「清空全部数据」前释放数据库句柄。 */
export function closeSecretDb(): void {
  const pending = dbPromise
  dbPromise = null
  if (pending) {
    void pending.then((db) => db.close()).catch(() => undefined)
  }
}

/** 删除整个敏感配置库（设备密钥与 API Key 配置），不可恢复。 */
export async function deleteSecretDatabase(): Promise<void> {
  const pending = dbPromise
  dbPromise = null
  if (pending) {
    try {
      ;(await pending).close()
    } catch {
      // 连接已损坏时忽略关闭错误，继续删除。
    }
  }
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME)
    request.onsuccess = () => {
      resolve()
    }
    request.onerror = () => {
      reject(
        new AppError({
          code: errorCodes.storageUnavailable,
          message: '删除本地敏感配置数据库失败',
          cause: request.error,
        }),
      )
    }
    // 其他标签页仍持有连接时，浏览器会阻塞删除；此处不假装成功。
    request.onblocked = () => {
      reject(
        new AppError({
          code: errorCodes.storageUnavailable,
          message: '其他页面仍占用本地数据库，请关闭后重试',
        }),
      )
    }
  })
}

/** 仅测试使用：清空打开的连接缓存，避免跨用例持有旧句柄。 */
export function resetSecretStoreForTests(): void {
  dbPromise = null
}
