import { env } from '@/lib/env'

/**
 * 把后端返回的本地资源路径解析为浏览器可访问地址。
 *
 * QQ 头像保存在 Relation 用户目录，由本机 API 以 `/api/v1/qq-avatars/<令牌>`
 * 提供；微信和其他外部头像通常是完整 http(s) 地址，保持原样。
 */
export function assetUrl(value: string | null | undefined): string | null {
  if (!value) return null
  if (/^(?:data:|blob:|https?:\/\/)/i.test(value)) return value
  if (!value.startsWith('/')) return value
  return `${env.apiBaseUrl}${value}`
}
