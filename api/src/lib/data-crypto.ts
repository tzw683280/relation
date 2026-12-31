import { spawnSync } from 'node:child_process'
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { config } from '../config.js'
import { dpapiCommand } from './dpapi.js'

/**
 * 敏感字段应用层加密（AES-256-GCM）。
 *
 * 背景：嵌入式 PGlite / PostgreSQL 不支持透明数据加密（TDE），因此无法可靠地
 * 对整个数据库文件做静态加密。本模块只对「聊天正文、关系报告正文」等敏感字段
 * 做列级加密，索引与时间等查询字段保持明文，保证分页、时间范围与增量分析不受影响。
 *
 * 密钥：
 * - 本机数据主密钥为 32 字节随机值，使用 Windows DPAPI（当前用户范围）包裹后写入
 *   `<dataDir>/keys/data-keys.json`，不写入数据库、配置、日志或备份；
 * - 密文格式 `enc:<keyId>:<base64(iv|tag|ciphertext)>`，支持多把密钥并存与轮换；
 * - 非 Windows 环境（开发/CI）回退为 0600 权限的裸密钥文件，仅作权限保护，
 *   报告中必须如实标注为「部分实现」。
 *
 * 兼容：未加密的历史值原样返回。本机 API 启动后会自动把历史明文转为密文。
 */

const KEY_FILE = 'keys/data-keys.json'
const CIPHER_PREFIX = 'enc:'
const AAD = Buffer.from('relation-field-v1', 'utf8')
const IV_LENGTH = 12
const TAG_LENGTH = 16

interface KeyFile {
  version: 1
  active: string
  keys: Record<string, string>
}

let keyFileCache: KeyFile | null = null
const keyCache = new Map<string, Buffer>()
let warnedFallback = false

function encryptionEnabled(): boolean {
  if (process.env.RELATION_FIELD_ENCRYPTION === 'false') return false
  if (process.env.RELATION_FIELD_ENCRYPTION === 'true') return true
  return config.localMode
}

function keyFilePath(): string {
  return path.join(config.dataDir, KEY_FILE)
}

function warn(message: string): void {
  // 只记录事件，不记录密钥、正文或账号。
  console.warn(`[data-crypto] ${message}`)
}

function dpapiAvailable(): boolean {
  return process.platform === 'win32'
}

function dpapiTransform(payload: Buffer, protect: boolean): Buffer {
  // 密钥及旧快照仍为同一 DPAPI 二进制格式。按输入大小预留封装余量，
  // 避免 Base64 膨胀和 Node 同步子进程默认的 1 MiB 输出上限。
  const { program, args } = dpapiCommand(protect ? 'Protect' : 'Unprotect')
  const result = spawnSync(program, args, {
    input: payload,
    maxBuffer: payload.length + 1024 * 1024,
    timeout: 120_000,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  if (result.error || result.status !== 0 || !result.stdout?.length) {
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.status
    throw new Error(`DPAPI ${protect ? '保护' : '还原'}失败（${code ?? '中断'}）`)
  }
  return result.stdout
}

function wrapKey(raw: Buffer): string {
  if (dpapiAvailable()) return `dpapi:${dpapiTransform(raw, true).toString('base64')}`
  if (!warnedFallback) {
    warnedFallback = true
    warn('当前系统不支持 DPAPI，密钥改用权限保护文件存储；保护强度低于 Windows DPAPI')
  }
  return `raw:${raw.toString('base64')}`
}

function unwrapKey(wrapped: string): Buffer {
  if (wrapped.startsWith('dpapi:')) {
    return dpapiTransform(Buffer.from(wrapped.slice(6), 'base64'), false)
  }
  if (wrapped.startsWith('raw:')) return Buffer.from(wrapped.slice(4), 'base64')
  throw new Error('数据密钥格式无法识别')
}

function newKeyId(): string {
  return `k${randomBytes(5).toString('hex')}`
}

function parseKeyFile(file: string): KeyFile {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as KeyFile
  if (!parsed.active || !parsed.keys?.[parsed.active]) {
    throw new Error('数据密钥文件损坏：缺少当前生效密钥')
  }
  return parsed
}

function readKeyFile(): KeyFile {
  const file = keyFilePath()
  if (fs.existsSync(file)) return parseKeyFile(file)

  const id = newKeyId()
  const created: KeyFile = {
    version: 1,
    active: id,
    keys: { [id]: wrapKey(randomBytes(32)) },
  }
  if (!writeKeyFile(created, true)) {
    // 密钥文件已被其他进程创建：读取已有密钥，绝不覆盖。
    return parseKeyFile(file)
  }
  // 新建密钥必须留痕，避免密钥缺失时静默生成。
  warn('数据密钥文件不存在，已生成新的本机数据密钥；历史密文不会被删除或覆盖')
  return created
}

/**
 * 写入密钥文件。
 * onlyIfMissing 为 true 时绝不覆盖已存在的文件，返回是否真的写入。
 */
function writeKeyFile(file: KeyFile, onlyIfMissing = false): boolean {
  const target = keyFilePath()
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  if (onlyIfMissing && fs.existsSync(target)) return false
  const temp = `${target}.tmp`
  fs.writeFileSync(temp, JSON.stringify(file, null, 2), { mode: 0o600 })
  fs.renameSync(temp, target)
  try {
    fs.chmodSync(target, 0o600)
  } catch {
    // Windows 上 chmod 影响有限，目录本身位于当前用户的 %LOCALAPPDATA%。
  }
  return true
}

function loadKeyRing(): KeyFile {
  if (!keyFileCache) keyFileCache = readKeyFile()
  return keyFileCache
}

function keyFor(id: string): Buffer {
  const cached = keyCache.get(id)
  if (cached) return cached
  const ring = loadKeyRing()
  const wrapped = ring.keys[id]
  if (!wrapped) throw new Error(`数据密钥 ${id} 不存在`)
  const raw = unwrapKey(wrapped)
  keyCache.set(id, raw)
  return raw
}

function activeKey(): { id: string; key: Buffer } {
  const ring = loadKeyRing()
  return { id: ring.active, key: keyFor(ring.active) }
}

export function isFieldEncryptionEnabled(): boolean {
  return encryptionEnabled()
}

export function dataKeyFileExists(): boolean {
  return fs.existsSync(keyFilePath())
}

/** 仅供测试重置内存中的密钥缓存，不读写磁盘。 */
export function resetDataKeyCache(): void {
  keyFileCache = null
  keyCache.clear()
}

export function isEncryptedField(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(CIPHER_PREFIX)
}

function ciphertextKeyId(value: string): string {
  const rest = value.slice(CIPHER_PREFIX.length)
  const index = rest.indexOf(':')
  return index > 0 ? rest.slice(0, index) : ''
}

/** 加密任意文本；空值、已加密值与关闭加密时原样返回。 */
export function encryptText(plain: string | null | undefined): string | null {
  if (plain === null || plain === undefined) return null
  if (!encryptionEnabled()) return plain
  if (isEncryptedField(plain)) return plain
  const { id, key } = activeKey()
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(AAD)
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const payload = Buffer.concat([iv, tag, ciphertext])
  return `${CIPHER_PREFIX}${id}:${payload.toString('base64')}`
}

/** 迁移与快照必须严格还原，不能将界面占位符写入备份。 */
export function decryptFieldStrict(value: string): string {
  const id = ciphertextKeyId(value)
  const key = keyFor(id)
  const payload = Buffer.from(value.slice(CIPHER_PREFIX.length + id.length + 1), 'base64')
  // 空字符串加密后只有 IV+TAG，没有密文体；长度不足才视为损坏。
  if (payload.length < IV_LENGTH + TAG_LENGTH) throw new Error('密文长度异常')
  const iv = payload.subarray(0, IV_LENGTH)
  const tag = payload.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH)
  const ciphertext = payload.subarray(IV_LENGTH + TAG_LENGTH)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(AAD)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

/** 解密文本；历史明文与空值原样返回；密钥不匹配时返回占位符并告警。 */
export function decryptText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  if (!isEncryptedField(value)) return value
  try {
    return decryptFieldStrict(value)
  } catch {
    warn('字段解密失败：密钥缺失或不匹配，已返回占位内容（原始数据未被修改）')
    return '[内容无法解密]'
  }
}

/**
 * 把 JSON 值处理为可直接写入 jsonb 列的文本：
 * - 加密开启时写入 JSON 字符串形式的密文（`"enc:<keyId>:..."`）；
 * - 未开启时写入普通 JSON，保持与历史行为一致。
 */
export function encryptJson(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (!encryptionEnabled()) return JSON.stringify(value)
  if (isEncryptedField(value)) return JSON.stringify(value)
  return JSON.stringify(encryptText(JSON.stringify(value)))
}

/** 读取 JSONB 列：兼容历史明文对象、明文字符串与密文字符串。 */
export function decryptJson<T = unknown>(value: unknown): T | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return value as T
  if (typeof value !== 'string') return value as T
  if (isEncryptedField(value)) {
    const plain = decryptText(value)
    if (plain === null || plain === '[内容无法解密]') return null
    try {
      return JSON.parse(plain) as T
    } catch {
      return null
    }
  }
  try {
    return JSON.parse(value) as T
  } catch {
    return null
  }
}

/** 轮换：生成新密钥并设为生效密钥；旧密文仍可解密，需运行迁移工具重加密。 */
export function rotateDataKey(): { previous: string; active: string } {
  const ring = loadKeyRing()
  const previous = ring.active
  const id = newKeyId()
  const next: KeyFile = {
    version: 1,
    active: id,
    keys: { ...ring.keys, [id]: wrapKey(randomBytes(32)) },
  }
  writeKeyFile(next)
  keyFileCache = next
  return { previous, active: id }
}

/** 删除除当前生效密钥外的旧密钥；只能在全部数据重加密并校验后调用。 */
export function pruneInactiveKeys(): string[] {
  const ring = loadKeyRing()
  const removed = Object.keys(ring.keys).filter((id) => id !== ring.active)
  if (removed.length > 0) {
    const activeWrapped = ring.keys[ring.active]
    if (!activeWrapped) throw new Error('数据密钥文件损坏：当前生效密钥缺失')
    const next: KeyFile = {
      version: 1,
      active: ring.active,
      keys: { [ring.active]: activeWrapped },
    }
    writeKeyFile(next)
    keyFileCache = next
    for (const id of removed) keyCache.delete(id)
  }
  return removed
}

export function currentKeyId(): string {
  return loadKeyRing().active
}

/** 受控的密钥文件路径（用于审计报告，不包含密钥内容）。 */
export function keyFilePathForAudit(): string {
  return keyFilePath()
}

/** 使用 DPAPI 保护任意二进制内容（Windows）；非 Windows 返回 null。 */
export function protectBuffer(payload: Buffer): Buffer | null {
  if (!dpapiAvailable()) return null
  return dpapiTransform(payload, true)
}

/** 还原 DPAPI 保护的二进制内容；仅限同一 Windows 用户。 */
export function unprotectBuffer(payload: Buffer): Buffer | null {
  if (!dpapiAvailable()) return null
  return dpapiTransform(payload, false)
}

/** 使用 DPAPI 保护任意文件的备份快照（Windows）；非 Windows 返回 null。 */
export function protectSnapshotFile(source: string, target: string): boolean {
  if (!dpapiAvailable()) return false
  const raw = fs.readFileSync(source)
  fs.writeFileSync(target, dpapiTransform(raw, true), { mode: 0o600 })
  return true
}

/** 还原 DPAPI 保护的文件快照（仅限同一 Windows 用户，不能跨设备）。 */
export function unprotectSnapshotFile(source: string, target: string): boolean {
  if (!dpapiAvailable()) return false
  const wrapped = fs.readFileSync(source)
  fs.writeFileSync(target, dpapiTransform(wrapped, false), { mode: 0o600 })
  return true
}

/** 校验同一密钥下的加解密闭环（迁移前自检，不接触真实数据）。 */
export function selfTest(): boolean {
  const plain = `relation-selftest-${Date.now()}`
  const encrypted = encryptText(plain)
  if (!encrypted || !isEncryptedField(encrypted)) return false
  return decryptText(encrypted) === plain
}
