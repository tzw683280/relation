import { createHash } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { config } from '../../config.js'
import { signQqAvatar, verifyQqAvatar } from '../../lib/asset-token.js'

/**
 * 联系人头像统一解析。
 *
 * 所有创建/更新联系人的入口都应经过这里：
 * - QQ 优先使用调用方提供且真实存在的缓存文件，其次按「账号 UIN + 内部 UID」在本机头像缓存中查找；
 * - 微信等平台沿用调用方提供的可访问地址（wx4 的 CDN 头像地址）；
 * - 找不到真实头像时返回 null，由界面显示中性占位图标，绝不伪造。
 *
 * 解析过程只读本机头像缓存，不读取 QQ 数据库，也不按昵称跨账号匹配。
 * QQ 头像对外只暴露不透明令牌地址，旧 `/api/v1/qq-assets/<uin>/<file>` 引用在返回前转换。
 */

const QQ_AVATAR_URL = /^\/api\/v1\/qq-avatars\/([A-Za-z0-9_-]+)$/
const QQ_ASSET_URL =
  /^\/api\/v1\/qq-assets\/([1-9]\d{4,19})\/([A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp))$/
const QQ_ASSET_FILE = /^[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp)$/
const QQ_EXTERNAL_ID = /^qq:([1-9]\d{4,19}):(private|group):(.+)$/
const UIN_PATTERN = /^[1-9]\d{4,19}$/

export interface AvatarContactInput {
  source: string
  externalId: string
  displayName: string
  metadata?: Record<string, unknown> | null
  avatarUrl?: string | null
}

export interface AvatarResolver {
  /** 返回可直接入库的头像地址；无法获取时返回 null。 */
  resolve(input: AvatarContactInput): Promise<string | null>
  /** 判断已入库的头像引用当前是否仍然有效。 */
  isValid(url: string | null | undefined): Promise<boolean>
}

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex')
}

function accountUinOf(input: AvatarContactInput): string | null {
  const raw = input.metadata?.accountUin
  if (typeof raw === 'string' && UIN_PATTERN.test(raw)) return raw
  const match = QQ_EXTERNAL_ID.exec(input.externalId)
  return match?.[1] ?? null
}

/** 生成对外可用的 QQ 头像地址；无法签名时返回 null，由界面显示占位图。 */
export function qqAvatarUrl(uin: string, file: string): string | null {
  const token = signQqAvatar(uin, file)
  return token ? `/api/v1/qq-avatars/${token}` : null
}

/**
 * 把历史 `/api/v1/qq-assets/<uin>/<file>` 引用转换为不透明令牌地址。
 * 其他地址（远程 CDN、新令牌地址）原样返回；无法转换的旧引用返回 null，避免继续暴露 QQ 号。
 */
export function normalizeQqAvatarUrl(url: string | null | undefined): string | null {
  if (!url) return null
  const index = url.indexOf('/api/v1/qq-assets/')
  if (index < 0) return url
  const match = QQ_ASSET_URL.exec(url.slice(index))
  if (!match?.[1] || !match[2]) return null
  return qqAvatarUrl(match[1], match[2])
}

// Signing uses random nonces. A new token does not mean a new avatar.
export function sameQqAvatar(a:unknown,b:unknown):boolean {
  function ref(url:unknown){
    if(typeof url!=='string')return null
    const token=QQ_AVATAR_URL.exec(url)?.[1]
    return token?verifyQqAvatar(token):null
  }
  const left=ref(a),right=ref(b)
  return !!left && !!right && left.uin===right.uin && left.file===right.file
}

export function createAvatarResolver(options: { rootDir?: string } = {}): AvatarResolver {
  const rootDir = options.rootDir ?? config.qqAvatarDir
  const listings = new Map<string, Promise<string[]>>()
  const existing = new Map<string, Promise<boolean>>()

  function listFiles(uin: string): Promise<string[]> {
    const cached = listings.get(uin)
    if (cached) return cached
    const task = readdir(path.join(rootDir, uin))
      .then(async (files) => {
        const valid = files.filter((file) => QQ_ASSET_FILE.test(file))
        const stamped = await Promise.all(
          valid.map(async (file) => {
            try {
              const info = await stat(path.join(rootDir, uin, file))
              return info.isFile() ? { file, mtime: info.mtimeMs } : null
            } catch {
              return null
            }
          }),
        )
        return stamped
          .filter((item): item is { file: string; mtime: number } => item !== null)
          .sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file))
          .map((item) => item.file)
      })
      .catch(() => [] as string[])
    listings.set(uin, task)
    return task
  }

  function fileExists(uin: string, file: string): Promise<boolean> {
    const key = `${uin}/${file}`
    const cached = existing.get(key)
    if (cached) return cached
    const task = stat(path.join(rootDir, uin, file))
      .then((info) => info.isFile() && info.size > 0)
      .catch(() => false)
    existing.set(key, task)
    return task
  }

  async function isValid(url: string | null | undefined): Promise<boolean> {
    if (!url) return false
    // 兼容本机相对地址与带 host 的绝对地址。
    const tokenIndex = url.indexOf('/api/v1/qq-avatars/')
    if (tokenIndex >= 0) {
      const tokenUrl = QQ_AVATAR_URL.exec(url.slice(tokenIndex))
      const ref = tokenUrl?.[1] ? verifyQqAvatar(tokenUrl[1]) : null
      return ref ? fileExists(ref.uin, ref.file) : false
    }
    if (url.includes('/api/v1/qq-assets/')) {
      const qq = QQ_ASSET_URL.exec(url.slice(url.indexOf('/api/v1/qq-assets/')))
      if (!qq?.[1] || !qq[2]) return false
      return fileExists(qq[1], qq[2])
    }
    // 远程头像无法离线校验，保留调用方与 wx4 给出的真实地址。
    return /^https?:\/\//i.test(url)
  }

  async function resolve(input: AvatarContactInput): Promise<string | null> {
    const provided = input.avatarUrl?.trim() || null
    if (provided && (await isValid(provided))) {
      if (input.source !== 'qq') return /^https?:\/\//i.test(provided) ? provided : null
      const normalized = normalizeQqAvatarUrl(provided)
      const signed = QQ_AVATAR_URL.exec(normalized ?? '')?.[1]
      if (signed && verifyQqAvatar(signed)?.uin === QQ_EXTERNAL_ID.exec(input.externalId)?.[1]) return normalized
    }

    if (input.source !== 'qq') return null

    const uin = accountUinOf(input)
    if (!uin) return null

    const keys: string[] = []
    const uid = input.metadata?.uid
    if (typeof uid === 'string' && uid) keys.push(uid)
    // 群资料库没有稳定内部 UID 时，QQ 引擎按唯一会话名缓存群头像。
    if(input.externalId.includes(':group:')){
      keys.push('group:'+input.externalId.split(':')[3])
      if(!input.metadata?.stableGroupAvatar) keys.push('name:'+input.displayName)
    }

    const files = await listFiles(uin)
    for (const key of keys) {
      const prefix = `${md5(key)}-`
      const matches = files.filter((item) => item.startsWith(prefix))
      // 同一 UID 或群号可能保留上一版文件，按更新时间取最新；
      // 仅按会话名兜底的历史键仍要求唯一，避免同名群串用头像。
      const file =
        matches.length === 1 ? matches[0] : key.startsWith('name:') ? undefined : matches[0]
      if (file && (await fileExists(uin, file))) {
        return qqAvatarUrl(uin, file)
      }
    }
    return null
  }

  return { resolve, isValid }
}
