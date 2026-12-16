import { apiRequest } from '@/lib/api-client'
import { env } from '@/lib/env'
import { AppError, errorCodes } from '@/lib/errors'

/** 聊天媒体的前端类型与云端口径。 */

export type MediaKind = 'image' | 'sticker'
export type MediaStatus = 'ready' | 'encrypted' | 'missing' | 'failed'
export type MediaSource = 'wechat' | 'qq'

export interface MediaItemInput {
  externalMessageId: string
  kind: MediaKind
  sha256: string | null
  thumbSha256?: string | null
  mime: string
  byteSize: number
  fileName?: string | null
  width?: number | null
  height?: number | null
  status: MediaStatus
}

export interface MediaImportResult {
  received: number
  linked: number
  unmatched: number
  missingFiles: number
}

export interface MediaItem {
  id: string
  messageId: string | null
  kind: MediaKind
  sha256: string | null
  thumbSha256: string | null
  mime: string
  byteSize: number
  width: number | null
  height: number | null
  status: MediaStatus
  fileName: string | null
  externalMessageId: string | null
  senderName: string | null
  senderIsSelf: boolean | null
  sentAt: string | null
  url: string | null
  thumbUrl: string | null
}

export interface MediaStats {
  images: number
  stickers: number
  total: number
  byStatus: Record<MediaStatus, number>
  bytes: number
  files: number
}

export interface VisionCacheEntry {
  sha256: string
  summary: string
  providerId: string
  model: string
  updatedAt: string
}

export function importMedia(
  token: string,
  input: {
    source: MediaSource
    contactExternalId?: string
    contactId?: string
    items: MediaItemInput[]
  },
): Promise<MediaImportResult> {
  return apiRequest<MediaImportResult>('/api/v1/media/import', {
    method: 'POST',
    token,
    body: input,
  })
}

export async function listMedia(
  token: string,
  contactId: string,
  options: { kind?: MediaKind; limit?: number } = {},
): Promise<MediaItem[]> {
  const search = new URLSearchParams({ contactId, limit: String(options.limit ?? 2000) })
  if (options.kind) search.set('kind', options.kind)
  const data = await apiRequest<{ items: MediaItem[] }>(`/api/v1/media/items?${search}`, { token })
  return data.items
}

export function getMediaStats(token: string, contactId: string): Promise<MediaStats> {
  return apiRequest<MediaStats>(
    `/api/v1/media/stats?contactId=${encodeURIComponent(contactId)}`,
    { token },
  )
}

/** 读取媒体文件为 Blob；鉴权头由前端携带，<img> 不能直接使用该地址。 */
export async function fetchMediaBlob(
  token: string,
  sha256: string,
  signal?: AbortSignal,
): Promise<Blob> {
  let response: Response
  try {
    response = await fetch(`${env.apiBaseUrl}/api/v1/media/${sha256}/file`, {
      headers: { authorization: `Bearer ${token}` },
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new AppError({
      code: errorCodes.networkFailed,
      message: '读取本机媒体文件失败',
      cause: error,
      retryable: true,
    })
  }
  if (!response.ok) {
    throw new AppError({
      code: response.status === 404 ? errorCodes.notFound : errorCodes.unknown,
      message: response.status === 404 ? '媒体文件已被清理' : '读取媒体文件失败',
      context: { status: response.status },
    })
  }
  return response.blob()
}

export async function loadVisionCache(
  token: string,
  shas: string[],
): Promise<Map<string, VisionCacheEntry>> {
  const unique = [...new Set(shas)].slice(0, 200)
  if (unique.length === 0) return new Map()
  const data = await apiRequest<{ items: VisionCacheEntry[] }>(
    `/api/v1/media/vision-cache?sha256=${encodeURIComponent(unique.join(','))}`,
    { token },
  )
  return new Map(data.items.map((item) => [item.sha256, item]))
}

export function saveVisionCache(
  token: string,
  entry: { sha256: string; summary: string; providerId: string; model: string },
): Promise<{ saved: boolean }> {
  return apiRequest<{ saved: boolean }>('/api/v1/media/vision-cache', {
    method: 'POST',
    token,
    body: entry,
  })
}
