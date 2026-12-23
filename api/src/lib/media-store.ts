import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { config } from '../config.js'

/**
 * 本机媒体文件存储。
 *
 * 约束：
 * - 文件按内容 SHA-256 命名（`<sha前两位>/<sha><扩展名>`），相同内容天然去重；
 * - 只读写 config.mediaDir 之内，所有路径按 SHA-256 白名单校验，拒绝路径穿越；
 * - 写入使用临时文件 + rename，避免中断留下半截文件；
 * - 不覆盖已有原图；压缩/识别结果分别保存在数据库与缓存中。
 */

export const SHA256_PATTERN = /^[a-f0-9]{64}$/

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
}

/** 只接受常见图片格式；未知格式按二进制保存，不交给浏览器内联渲染。 */
export function extensionFor(mime: string): string {
  return MIME_EXT[mime.toLowerCase()] ?? '.bin'
}

export function mediaRoot(): string {
  return path.resolve(config.mediaDir)
}

export function isSafeSha(sha256: string): boolean {
  return SHA256_PATTERN.test(sha256)
}

function shardDir(sha256: string): string {
  return path.join(mediaRoot(), sha256.slice(0, 2))
}

export async function writeMediaFile(
  sha256: string,
  data: Buffer,
  mime: string,
): Promise<string> {
  if (!isSafeSha(sha256)) throw new Error('非法媒体标识')
  const actual = createHash('sha256').update(data).digest('hex')
  if (actual !== sha256) throw new Error('媒体内容与 SHA-256 不一致')
  const dir = shardDir(sha256)
  await mkdir(dir, { recursive: true })
  const target = path.join(dir, `${sha256}${extensionFor(mime)}`)
  try {
    const existing = await readFile(target)
    if (existing.equals(data)) return target
  } catch {
    // 文件不存在或不可读时直接写入。
  }
  const temporary = `${target}.${process.pid}.part`
  await writeFile(temporary, data)
  await rename(temporary, target)
  return target
}

/** 按 SHA-256 查找已存在的媒体文件；扩展名由实际文件决定。 */
export async function findMediaFile(
  sha256: string,
): Promise<{ path: string; mime: string } | null> {
  if (!isSafeSha(sha256)) return null
  const dir = shardDir(sha256)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return null
  }
  const name = names.find(
    (item) =>
      !item.endsWith('.part') &&
      (item === sha256 || item.startsWith(`${sha256}.`)),
  )
  if (!name) return null
  const full = path.join(dir, name)
  const ext = path.extname(name).toLowerCase()
  const mime =
    Object.entries(MIME_EXT).find(([, value]) => value === ext)?.[0] ?? 'application/octet-stream'
  return { path: full, mime }
}

export async function readMediaFile(
  sha256: string,
): Promise<{ data: Buffer; mime: string } | null> {
  const found = await findMediaFile(sha256)
  if (!found) return null
  try {
    return { data: await readFile(found.path), mime: found.mime }
  } catch {
    return null
  }
}

/** 删除单个媒体文件（含缩略图之外的扩展名变体）；文件不存在视为成功。 */
export async function removeMediaFile(sha256: string): Promise<boolean> {
  if (!isSafeSha(sha256)) throw new Error('非法媒体标识')
  const dir = shardDir(sha256)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return false
  }
  let removed = false
  for (const name of names) {
    if (name !== sha256 && !name.startsWith(`${sha256}.`)) continue
    try {
      await unlink(path.join(dir, name))
      removed = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return removed
}

/** 清空媒体目录：只用于删除当前用户全部数据；目录固定在配置路径内。 */
export async function clearMediaDir(): Promise<number> {
  const root = mediaRoot()
  let removed = 0
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{2}$/.test(entry.name)) continue
    const dir = path.join(root, entry.name)
    let files: string[]
    try {
      files = await readdir(dir)
    } catch {
      continue
    }
    for (const file of files) {
      if (!/^[a-f0-9]{64}(\.[a-z0-9]{1,8})?$/.test(file)) continue
      try {
        await unlink(path.join(dir, file))
        removed += 1
      } catch {
        // 单个文件删除失败不阻断整体清理，后续可重试。
      }
    }
  }
  return removed
}
