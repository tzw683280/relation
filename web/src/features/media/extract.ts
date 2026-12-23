import { localRequest } from '@/lib/local-assistant/client'
import { assistantBaseUrl } from '@/lib/local-assistant/client'
import { importMedia, type MediaImportResult, type MediaItemInput, type MediaStatus } from './api'

/**
 * 本机媒体提取编排：调用本地助手 → 取得逐消息媒体描述 → 注册到云端关联表。
 * 提取与 AI 分析完全独立：这里不调用任何模型。
 */

interface EngineMediaItem {
  localId?: number | null
  shard?: number
  serverId?: string | null
  externalMessageId?: string | null
  /** QQ 会话外部标识，用于按联系人分组注册。 */
  contactExternalId?: string | null
  kind: 'image' | 'sticker'
  sha256: string | null
  thumbSha256?: string | null
  mime: string
  byteSize: number
  fileName?: string | null
  width?: number | null
  height?: number | null
  status: MediaStatus
  type?: number
}

interface EngineMediaCounts {
  images: number
  stickers: number
  ready: number
  encrypted: number
  missing: number
  failed: number
  bytes: number
}

export type MediaCounts = EngineMediaCounts

export interface ExtractOutcome {
  items: MediaItemInput[]
  counts: EngineMediaCounts
  /** 按联系人 externalId 分组（QQ 多会话提取时使用）。 */
  groups?: Record<string, MediaItemInput[]>
}

export interface ExtractProgress {
  done: number
  total: number
  current: string | null
}

const EMPTY_COUNTS: EngineMediaCounts = {
  images: 0,
  stickers: 0,
  ready: 0,
  encrypted: 0,
  missing: 0,
  failed: 0,
  bytes: 0,
}

function toInput(item: EngineMediaItem): MediaItemInput | null {
  // 微信消息以 serverId 作为导入时的 externalId；没有 serverId 的用 local-<id>。
  const externalMessageId =
    item.externalMessageId ??
    (item.serverId && item.serverId !== '0' ? String(item.serverId) : null) ??
    (item.localId != null ? `local-${item.localId}${item.shard ? '-' + item.shard : ''}` : null)
  if (!externalMessageId) return null
  return {
    externalMessageId,
    kind: item.kind,
    sha256: item.sha256 ?? null,
    thumbSha256: item.thumbSha256 ?? null,
    mime: item.mime,
    byteSize: item.byteSize,
    fileName: item.fileName ?? null,
    width: item.width ?? null,
    height: item.height ?? null,
    status: item.status,
  }
}

function normalizeCounts(raw: Partial<EngineMediaCounts> | undefined): EngineMediaCounts {
  return {
    images: Number(raw?.images ?? 0),
    stickers: Number(raw?.stickers ?? 0),
    ready: Number(raw?.ready ?? 0),
    encrypted: Number(raw?.encrypted ?? 0),
    missing: Number(raw?.missing ?? 0),
    failed: Number(raw?.failed ?? 0),
    bytes: Number(raw?.bytes ?? 0),
  }
}

export async function extractWechatMedia(
  token: string,
  input: {
    session: string
    wxid?: string | null
    start?: number
    end?: number
    maxItems?: number
    signal?: AbortSignal
  },
): Promise<ExtractOutcome> {
  const data = await localRequest<{
    items: EngineMediaItem[]
    counts?: Partial<EngineMediaCounts>
  }>('/wechat/media', {
    method: 'POST',
    token,
    body: {
      session: input.session,
      ...(input.wxid ? { wxid: input.wxid } : {}),
      ...(input.start ? { start: input.start } : {}),
      ...(input.end ? { end: input.end } : {}),
      ...(input.maxItems ? { maxItems: input.maxItems } : {}),
    },
    signal: input.signal,
    timeoutMs: 600_000,
  })
  return {
    items: data.items.map(toInput).filter((item): item is MediaItemInput => item !== null),
    counts: normalizeCounts(data.counts),
  }
}

export async function extractQqMedia(
  token: string,
  input: {
    sessions: string[]
    account?: string | null
    start?: string
    end?: string
    limit?: number
    signal?: AbortSignal
  },
): Promise<ExtractOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 600_000)
  const relay = () => controller.abort()
  input.signal?.addEventListener('abort', relay, { once: true })
  let response: Response | null = null
  try {
    response = await fetch(`${assistantBaseUrl()}/qq/media`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: input.sessions,
        ...(input.account ? { account: input.account } : {}),
        ...(input.start ? { start: input.start } : {}),
        ...(input.end ? { end: input.end } : {}),
        ...(input.limit ? { limit: input.limit } : {}),
      }),
      signal: controller.signal,
      redirect: 'error',
    })
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener('abort', relay)
  }
  if (!response) throw new Error('QQ 媒体提取未返回响应')
  const raw = (await response.json().catch(() => null)) as {
    ok?: boolean
    data?: { media?: { items?: EngineMediaItem[]; counts?: Partial<EngineMediaCounts> } }
    error?: { message?: string }
  } | null
  if (!response.ok || raw?.ok !== true) {
    throw new Error(raw?.error?.message || 'QQ 媒体提取失败')
  }
  const media = raw.data?.media ?? {}
  const groups: Record<string, MediaItemInput[]> = {}
  for (const item of media.items ?? []) {
    const mapped = toInput(item)
    if (!mapped) continue
    const key = item.contactExternalId
    if (!key) continue
    const list = groups[key] ?? []
    list.push(mapped)
    groups[key] = list
  }
  return {
    items: (media.items ?? []).map(toInput).filter((item): item is MediaItemInput => item !== null),
    counts: normalizeCounts(media.counts),
    groups,
  }
}

/** 分片注册，避免单个会话图片过多导致请求体与事务过大。 */
export async function registerMedia(input: {
  token: string
  source: 'wechat' | 'qq'
  contactExternalId: string
  items: MediaItemInput[]
}): Promise<MediaImportResult> {
  const chunkSize = 500
  const total: MediaImportResult = { received: 0, linked: 0, unmatched: 0, missingFiles: 0 }
  for (let index = 0; index < input.items.length; index += chunkSize) {
    const saved = await importMedia(input.token, {
      source: input.source,
      contactExternalId: input.contactExternalId,
      items: input.items.slice(index, index + chunkSize),
    })
    total.received += saved.received
    total.linked += saved.linked
    total.unmatched += saved.unmatched
    total.missingFiles += saved.missingFiles
  }
  return total
}

/** 汇总一组提取结果，用于界面展示数量与失败状态。 */
export function mergeCounts(list: Array<Partial<EngineMediaCounts>>): EngineMediaCounts {
  return list.reduce<EngineMediaCounts>(
    (total, item) => {
      const counts = normalizeCounts(item)
      return {
        images: total.images + counts.images,
        stickers: total.stickers + counts.stickers,
        ready: total.ready + counts.ready,
        encrypted: total.encrypted + counts.encrypted,
        missing: total.missing + counts.missing,
        failed: total.failed + counts.failed,
        bytes: total.bytes + counts.bytes,
      }
    },
    { ...EMPTY_COUNTS },
  )
}

export function describeMediaCounts(counts: EngineMediaCounts): string {
  const parts = [`图片 ${counts.images} 张`, `表情 ${counts.stickers} 个`]
  if (counts.missing > 0) parts.push(`未下载/缺失 ${counts.missing}`)
  if (counts.encrypted > 0) parts.push(`加密未解码 ${counts.encrypted}`)
  if (counts.failed > 0) parts.push(`失败 ${counts.failed}`)
  return parts.join(' · ')
}
