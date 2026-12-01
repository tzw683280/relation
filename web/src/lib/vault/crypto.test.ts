import { describe, expect, it } from 'vitest'

import { isAppError } from '@/lib/errors'
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  decryptJson,
  decryptText,
  deriveKek,
  encryptJson,
  encryptText,
  hmacHex,
  importAesKey,
  importHmacKey,
  randomBytes,
  recordAad,
  sha256Hex,
  utf8,
} from '@/lib/vault/crypto'

const AAD = recordAad('messages', 'm-1', 'c-1', 1, 1)
const isCryptoError = (error: unknown): boolean =>
  isAppError(error) && error.code === 'E_CRYPTO_FAILED'

function flipFirstByte(buffer: ArrayBuffer): ArrayBuffer {
  const copy = new Uint8Array(buffer.slice(0))
  copy[0] = (copy[0] ?? 0) ^ 0xff
  return copy.buffer
}

describe('记录级加密原语', () => {
  it('JSON 加解密往返保持一致', async () => {
    const key = await importAesKey(randomBytes(32))
    const value = { text: '今晚聊得有点晚', count: 2, nested: { ok: true } }
    const cipher = await encryptJson(key, value, AAD, 1)
    expect(cipher.ev).toBe(1)
    expect(cipher.ct.byteLength).toBeGreaterThan(0)
    expect(await decryptJson(key, cipher, AAD)).toEqual(value)
  })

  it('AAD 不一致时拒绝解密', async () => {
    const key = await importAesKey(randomBytes(32))
    const cipher = await encryptJson(key, { a: 1 }, AAD, 1)
    await expect(
      decryptJson(key, cipher, recordAad('messages', 'm-2', 'c-1', 1, 1)),
    ).rejects.toSatisfy(isCryptoError)
  })

  it('篡改 IV 或密文都会被认证失败检出', async () => {
    const key = await importAesKey(randomBytes(32))
    const cipher = await encryptJson(key, { a: 1 }, AAD, 1)

    await expect(decryptJson(key, { ...cipher, iv: randomBytes(12) }, AAD)).rejects.toSatisfy(
      isCryptoError,
    )
    await expect(
      decryptJson(key, { ...cipher, ct: flipFirstByte(cipher.ct) }, AAD),
    ).rejects.toSatisfy(isCryptoError)
  })

  it('相同明文每次使用不同 IV 与密文', async () => {
    const key = await importAesKey(randomBytes(32))
    const first = await encryptJson(key, { a: 1 }, AAD, 1)
    const second = await encryptJson(key, { a: 1 }, AAD, 1)
    expect(bytesToHex(first.iv)).not.toBe(bytesToHex(second.iv))
    expect(bytesToHex(new Uint8Array(first.ct))).not.toBe(
      bytesToHex(new Uint8Array(second.ct)),
    )
  })

  it('文本加解密与 Base64 往返', async () => {
    const key = await importAesKey(randomBytes(32))
    const cipher = await encryptText(key, '本地优先，隐私第一', AAD, 1)
    expect(await decryptText(key, cipher, AAD)).toBe('本地优先，隐私第一')

    const bytes = randomBytes(40)
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes)
  })

  it('HMAC 稳定且不同密钥得到不同摘要', async () => {
    const keyA = await importHmacKey(randomBytes(32))
    const keyB = await importHmacKey(randomBytes(32))
    const first = await hmacHex(keyA, 'hello')
    expect(first).toHaveLength(32)
    expect(await hmacHex(keyA, 'hello')).toBe(first)
    expect(await hmacHex(keyB, 'hello')).not.toBe(first)
  })

  it('SHA-256 与 hex 工具符合已知值', async () => {
    expect(await sha256Hex(utf8('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(bytesToHex(new Uint8Array([0, 15, 255]))).toBe('000fff')
  })

  it('PBKDF2 派生结果可重复，密码不同则密钥不同', async () => {
    const salt = randomBytes(16)
    const key = await deriveKek('correct horse', salt, 1_000)
    const same = await deriveKek('correct horse', salt, 1_000)
    const other = await deriveKek('wrong horse', salt, 1_000)

    const cipher = await encryptJson(key, { ok: true }, AAD, 1)
    expect(await decryptJson(same, cipher, AAD)).toEqual({ ok: true })
    await expect(decryptJson(other, cipher, AAD)).rejects.toSatisfy(isCryptoError)
  })
})
