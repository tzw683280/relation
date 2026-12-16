import { describe, expect, it } from 'vitest'

import { encryptText } from './data-crypto.js'
import { isValidQqAvatarRef, signQqAvatar, verifyQqAvatar } from './asset-token.js'

const UIN = '123456789'
const FILE = '0123456789abcdef0123456789abcdef-0123456789abcdef.jpg'

/** 构造任意载荷的令牌，用于覆盖伪造与路径穿越输入。 */
function tokenOf(payload: unknown): string {
  const encrypted = encryptText(JSON.stringify(payload))
  if (!encrypted) throw new Error('测试载荷加密失败')
  return Buffer.from(encrypted, 'utf8').toString('base64url')
}

describe('QQ 头像能力令牌', () => {
  it('合法账号与文件名可以签名并解出', () => {
    const token = signQqAvatar(UIN, FILE)
    expect(token).toBeTruthy()
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(verifyQqAvatar(token!)).toEqual({ uin: UIN, file: FILE })
  })

  it('支持 jpeg 扩展名与 20 位账号', () => {
    const token = signQqAvatar('12345678901234567890', 'avatar.jpeg')
    expect(verifyQqAvatar(token!)).toEqual({
      uin: '12345678901234567890',
      file: 'avatar.jpeg',
    })
  })

  it('拒绝非法账号：过短、前导零、非数字、超长', () => {
    expect(signQqAvatar('1234', FILE)).toBeNull()
    expect(signQqAvatar('0123456', FILE)).toBeNull()
    expect(signQqAvatar('12345abc', FILE)).toBeNull()
    expect(signQqAvatar('123456789012345678901', FILE)).toBeNull()
    expect(isValidQqAvatarRef(UIN, FILE)).toBe(true)
  })

  it('拒绝非法扩展名', () => {
    expect(signQqAvatar(UIN, 'avatar.gif')).toBeNull()
    expect(signQqAvatar(UIN, 'avatar.exe')).toBeNull()
    expect(signQqAvatar(UIN, 'avatar')).toBeNull()
    expect(signQqAvatar(UIN, 'avatar.JPG')).toBeNull()
  })

  it('拒绝包含路径穿越、绝对路径或分隔符的文件名', () => {
    const files = [
      '../secret.jpg',
      '../../etc/passwd.jpg',
      '..\\secret.jpg',
      'a/b.jpg',
      'a\\b.jpg',
      '/etc/passwd.jpg',
      'C:\\Windows\\win.jpg',
      'C:/Windows/win.jpg',
    ]
    for (const file of files) {
      expect(signQqAvatar(UIN, file)).toBeNull()
      // 即使绕过签名校验直接构造载荷，验签也必须拒绝。
      expect(verifyQqAvatar(tokenOf({ u: UIN, f: file }))).toBeNull()
    }
  })

  it('拒绝伪造账号字段的令牌', () => {
    expect(verifyQqAvatar(tokenOf({ u: '1234', f: FILE }))).toBeNull()
    expect(verifyQqAvatar(tokenOf({ u: '../12345', f: FILE }))).toBeNull()
    expect(verifyQqAvatar(tokenOf({ u: UIN, f: 'avatar.gif' }))).toBeNull()
    expect(verifyQqAvatar(tokenOf({ u: 123456789, f: FILE }))).toBeNull()
    expect(verifyQqAvatar(tokenOf({ uin: UIN, file: FILE }))).toBeNull()
    expect(verifyQqAvatar(tokenOf({ u: UIN }))).toBeNull()
    expect(verifyQqAvatar(tokenOf([UIN, FILE]))).toBeNull()
    expect(verifyQqAvatar(tokenOf('not-an-object'))).toBeNull()
  })

  it('拒绝格式错误或被篡改的令牌', () => {
    expect(verifyQqAvatar('')).toBeNull()
    expect(verifyQqAvatar('short')).toBeNull()
    expect(verifyQqAvatar('not base64 url!!!')).toBeNull()
    expect(verifyQqAvatar('a'.repeat(5000))).toBeNull()

    const token = signQqAvatar(UIN, FILE)!
    const tampered = `${token[0] === 'A' ? 'B' : 'A'}${token.slice(1)}`
    expect(verifyQqAvatar(tampered)).toBeNull()
  })
})
