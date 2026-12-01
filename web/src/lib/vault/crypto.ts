import { AppError, errorCodes } from '@/lib/errors'

/**
 * 记录级加密信封（AES-256-GCM）。
 *
 * 约定：
 * - 每条记录独立 12 字节随机 IV，禁止复用；
 * - AAD 由程序计算，不落库，绑定 store / 主键 / tenant / 信封版本 / 密钥版本；
 * - 密文以 ArrayBuffer 保存，避免 Base64 带来的体积与 CPU 开销；
 * - 本模块只做密码学原语，不认识业务实体。
 */

export const ENVELOPE_VERSION = 1
export const IV_BYTES = 12
export const AES_KEY_BYTES = 32
export const PBKDF2_ITERATIONS = 600_000
/** 安全下限：低于该值视为旧数据，应重新包裹。 */
export const PBKDF2_MIN_ITERATIONS = 310_000
export const SALT_BYTES = 16

export interface CipherRecord {
  /** 信封格式版本。 */
  ev: number
  /** 密钥版本，用于轮换。 */
  kv: number
  iv: Uint8Array<ArrayBuffer>
  ct: ArrayBuffer
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function utf8(value: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(value)
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length))
}

/**
 * 统一复制为本 realm 的字节副本。
 * IndexedDB / fake-indexeddb 读出的二进制可能来自其他 realm，部分 WebIDL 实现
 * 只接受本 realm 的 BufferSource，复制一次可避免跨 realm 校验失败。
 */
function toLocalBytes(value: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
  const source = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value)
  const copy = new Uint8Array(new ArrayBuffer(source.byteLength))
  copy.set(source)
  return copy
}

export function randomId(): string {
  return crypto.randomUUID()
}

/** 记录级 AAD：`store|primaryKey|tenant|ev|kv`。 */
export function recordAad(
  store: string,
  primaryKey: string,
  tenant: string,
  ev: number,
  kv: number,
): Uint8Array<ArrayBuffer> {
  return utf8(`${store}|${primaryKey}|${tenant}|${ev}|${kv}`)
}

export async function importAesKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    toLocalBytes(raw),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function importHmacKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    toLocalBytes(raw),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

/** PBKDF2-SHA256 派生 AES-256 KEK；KEK 不可导出，只用于包裹/解包密钥。 */
export async function deriveKek(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<CryptoKey> {
  try {
    const material = await crypto.subtle.importKey('raw', utf8(password), 'PBKDF2', false, [
      'deriveKey',
    ])
    return await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: toLocalBytes(salt), iterations, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
  } catch (error) {
    throw new AppError({
      code: errorCodes.cryptoFailed,
      message: '密钥派生失败',
      cause: error,
    })
  }
}

export async function encryptBytes(
  key: CryptoKey,
  bytes: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
  kv: number,
): Promise<CipherRecord> {
  try {
    const iv = randomBytes(IV_BYTES)
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      key,
      bytes,
    )
    return { ev: ENVELOPE_VERSION, kv, iv, ct }
  } catch (error) {
    throw new AppError({
      code: errorCodes.cryptoFailed,
      message: '加密失败',
      cause: error,
    })
  }
}

/** 原始解密：认证失败时抛出原生的 OperationError，由上层决定错误码。 */
export async function decryptBytesRaw(
  key: CryptoKey,
  cipher: CipherRecord,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toLocalBytes(cipher.iv), additionalData: toLocalBytes(aad) },
    key,
    toLocalBytes(cipher.ct),
  )
  return new Uint8Array(plain)
}

export async function decryptBytes(
  key: CryptoKey,
  cipher: CipherRecord,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return await decryptBytesRaw(key, cipher, aad)
  } catch (error) {
    throw new AppError({
      code: errorCodes.cryptoFailed,
      message: '解密失败，数据可能已损坏或被篡改',
      cause: error,
    })
  }
}

export async function encryptJson(
  key: CryptoKey,
  value: unknown,
  aad: Uint8Array<ArrayBuffer>,
  kv: number,
): Promise<CipherRecord> {
  return encryptBytes(key, utf8(JSON.stringify(value)), aad, kv)
}

export async function decryptJson<T>(
  key: CryptoKey,
  cipher: CipherRecord,
  aad: Uint8Array<ArrayBuffer>,
): Promise<T> {
  const bytes = await decryptBytes(key, cipher, aad)
  try {
    return JSON.parse(decoder.decode(bytes)) as T
  } catch (error) {
    throw new AppError({
      code: errorCodes.cryptoFailed,
      message: '解密后的内容不是合法 JSON',
      cause: error,
    })
  }
}

export async function encryptText(
  key: CryptoKey,
  text: string,
  aad: Uint8Array<ArrayBuffer>,
  kv: number,
): Promise<CipherRecord> {
  return encryptBytes(key, utf8(text), aad, kv)
}

export async function decryptText(
  key: CryptoKey,
  cipher: CipherRecord,
  aad: Uint8Array<ArrayBuffer>,
): Promise<string> {
  return decoder.decode(await decryptBytes(key, cipher, aad))
}

export async function sha256Hex(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return bytesToHex(new Uint8Array(digest))
}

/** HMAC-SHA-256，截断 128 位后以 hex 存储，避免明文哈希被字典反推。 */
export async function hmacHex(key: CryptoKey, message: string): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', key, utf8(message))
  return bytesToHex(new Uint8Array(signature).slice(0, 16))
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  let binary: string
  try {
    binary = atob(value)
  } catch (error) {
    throw new AppError({
      code: errorCodes.backupInvalid,
      message: 'Base64 内容无效',
      cause: error,
    })
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}
