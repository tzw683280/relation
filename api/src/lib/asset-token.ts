import {
  decryptText,
  encryptText,
  isEncryptedField,
  isFieldEncryptionEnabled,
} from './data-crypto.js'

/**
 * QQ 头像能力令牌。
 *
 * 头像通过 <img> 加载，浏览器无法附带 Authorization 头，因此不能直接给资源路由加登录校验。
 * 这里把「账号 UIN + 缓存文件名」加密后编码为不透明令牌：令牌本身就是访问凭证，
 * URL 中不出现完整 QQ 号；服务端解密后仍会再次严格校验，避免伪造内容触发路径穿越。
 *
 * 仅使用 data-crypto 的字段加密（AES-256-GCM，带认证标签），不额外持有密钥。
 */

const UIN_PATTERN = /^[1-9]\d{4,19}$/
const FILE_PATTERN = /^(?!.*\.\.)[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp)$/
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,4096}$/

export interface QqAvatarRef {
  uin: string
  file: string
}

/** UIN 必须为 5-20 位数字且不以 0 开头；文件名只允许安全字符和受控图片扩展名。 */
export function isValidQqAvatarRef(uin: string, file: string): boolean {
  return UIN_PATTERN.test(uin) && FILE_PATTERN.test(file)
}

/** 生成不透明令牌；参数不合法或字段加密不可用时返回 null。 */
export function signQqAvatar(uin: string, file: string): string | null {
  if (!isValidQqAvatarRef(uin, file)) return null
  try {
    const encrypted = encryptText(JSON.stringify({ u: uin, f: file }))
    if (!encrypted) return null
    // 加密开启时必须拿到真正的密文，否则令牌可被伪造。
    if (isFieldEncryptionEnabled() && !isEncryptedField(encrypted)) return null
    return Buffer.from(encrypted, 'utf8').toString('base64url')
  } catch {
    // 密钥不可用时只影响头像显示，不让联系人接口整体失败。
    return null
  }
}

/** 校验并解出令牌内容；任何格式、密文或字段异常都返回 null。 */
export function verifyQqAvatar(token: string): QqAvatarRef | null {
  if (!TOKEN_PATTERN.test(token)) return null

  let encoded: string
  try {
    encoded = Buffer.from(token, 'base64url').toString('utf8')
  } catch {
    return null
  }
  if (!encoded) return null
  // 加密开启时只接受密文；关闭加密时沿用 data-crypto 的明文兼容行为。
  if (isFieldEncryptionEnabled() && !isEncryptedField(encoded)) return null

  const plain = decryptText(encoded)
  if (!plain || plain === '[内容无法解密]') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(plain)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const record = parsed as Record<string, unknown>
  const uin = record.u
  const file = record.f
  if (typeof uin !== 'string' || typeof file !== 'string') return null
  if (!isValidQqAvatarRef(uin, file)) return null
  return { uin, file }
}
