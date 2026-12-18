import { requestChatCompletion, type ResolvedAnalysisProvider } from '@/features/analysis/provider'
import { fetchMediaBlob, listMedia, type MediaItem } from './api'

/**
 * 可选的图片理解增强。
 *
 * 约束：
 * - 独立视觉请求链路：每张图片只生成一段简短描述，主分析只接收描述文本；
 * - 不占用关系分析的输出预算，也不改变纯文本分析的任何行为；
 * - 表情包与动态 GIF 不进入视觉分析（只提取与展示）；
 * - 相同图片按 SHA-256 复用识别结果，重复分析不再调用模型。
 */

const MAX_IMAGE_EDGE = 1024
const MAX_IMAGES = 24
const MAX_SUMMARY_CHARS = 120
const MAX_CONTEXT_CHARS = 1400
const VISION_TIMEOUT_MS = 120_000

export interface ImageContextProgress {
  phase: 'preparing' | 'describing' | 'done'
  done: number
  total: number
  cached: number
  failed: number
}

export interface ImageContextResult {
  /** 注入主分析的图片描述文本；没有可用图片时为空字符串。 */
  context: string
  /** 可分析的普通图片总数。 */
  total: number
  analyzed: number
  cached: number
  failed: number
  /** 因状态不可用（未下载/加密/失败）而跳过的数量。 */
  unavailable: number
}

export interface BuildImageContextInput {
  token: string
  sessionId?: string
  contactId: string
  messageIds?: readonly string[]
  provider: ResolvedAnalysisProvider
  maxImages?: number
  signal?: AbortSignal
  onProgress?: (progress: ImageContextProgress) => void
}

function pickEvenly<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items
  const step = items.length / max
  return Array.from({ length: max }, (_, index) => items[Math.floor(index * step)] as T)
}

/** 把图片缩放到视觉模型可接受的大小；原图不受影响（只处理内存中的副本）。 */
async function toVisionDataUrl(blob: Blob): Promise<string | null> {
  if (!blob.type.startsWith('image/') || blob.type === 'image/gif') return null
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(blob)
  } catch {
    return null
  }
  try {
    const largest = Math.max(bitmap.width, bitmap.height)
    const scale = largest > MAX_IMAGE_EDGE ? MAX_IMAGE_EDGE / largest : 1
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return null
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
    context.drawImage(bitmap, 0, 0, width, height)
    return canvas.toDataURL('image/jpeg', 0.82)
  } finally {
    bitmap.close()
  }
}

function clipSummary(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length > MAX_SUMMARY_CHARS
    ? `${normalized.slice(0, MAX_SUMMARY_CHARS)}…`
    : normalized
}

function formatTime(value: string | null): string {
  if (!value) return '时间未知'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const pad = (unit: number) => String(unit).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

async function describeImage(
  input: BuildImageContextInput,
  item: MediaItem,
): Promise<{ summary: string; cached: boolean } | null> {
  if (!item.sha256) return null
  const blob = await fetchMediaBlob(input.token, item.sha256, input.signal)
  // 超大原图不送进视觉模型；压缩后仍无法处理时按失败统计，不阻断其余图片。
  if (blob.size > 25 * 1024 * 1024) return null
  const dataUrl = await toVisionDataUrl(blob)
  if (!dataUrl) return null
  const result = await requestChatCompletion({
    tracking: {
      token: input.token,
      contactId: input.contactId,
      sessionId: input.sessionId,
      stage: 'vision',
      context: [item.sha256, item.messageId],
      validate: (text) => Boolean(text.trim()),
    },
    config: input.provider.config,
    body: {
      model: input.provider.model,
      messages: [
        {
          role: 'system',
          content:
            '你是一个图像描述助手。只描述图片中可直接看到的内容：场景、人物数量与动作、' +
            '可见文字、情绪线索。不要推测画面外的信息，不要做人格判断。用中文回答，不超过 120 字。',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '请简要描述这张聊天图片中的内容。' },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
      max_tokens: 300,
      stream: false,
    },
    signal: input.signal,
    timeoutMs: VISION_TIMEOUT_MS,
  })
  if (!result.ok || result.truncated) return null
  const summary = clipSummary(result.content)
  return summary ? { summary, cached: !!result.diagnostics.reused } : null
}

export async function buildImageContext(
  input: BuildImageContextInput,
): Promise<ImageContextResult> {
  const maxImages = Math.max(1, Math.min(input.maxImages ?? MAX_IMAGES, 40))
  const allowed = input.messageIds ? new Set(input.messageIds) : null
  const all = (await listMedia(input.token, input.contactId, { kind: 'image' })).filter(
    (item) => !allowed || (item.messageId !== null && allowed.has(item.messageId)),
  )
  const unavailable = all.filter((item) => item.status !== 'ready' || !item.sha256).length
  const ready = all.filter((item) => item.status === 'ready' && item.sha256)
  const selected = pickEvenly(ready, maxImages)
  input.onProgress?.({
    phase: 'preparing',
    done: 0,
    total: selected.length,
    cached: 0,
    failed: 0,
  })
  if (selected.length === 0) {
    return { context: '', total: ready.length, analyzed: 0, cached: 0, failed: 0, unavailable }
  }

  // Legacy keys identify only the file, not the account, model, instructions or contact.
  const cache = new Set<string>()
  const summaries = new Map<string, string>()
  let analyzed = 0
  let failed = 0
  for (const item of selected) {
    const sha = item.sha256 as string
    if (summaries.has(sha)) continue
    if (input.signal?.aborted) break
    try {
      const summary = await describeImage(input, item)
      if (!summary) {
        failed += 1
      } else {
        summaries.set(sha, summary.summary)
        if (summary.cached) cache.add(sha)
        else analyzed += 1
      }
    } catch {
      failed += 1
    }
    input.onProgress?.({
      phase: 'describing',
      done: analyzed + failed + cache.size,
      total: selected.length,
      cached: cache.size,
      failed,
    })
  }

  const lines: string[] = []
  let length = 0
  for (const item of selected) {
    const summary = summaries.get(item.sha256 as string)
    if (!summary) continue
    const line = `- ${formatTime(item.sentAt)} ${item.senderIsSelf ? '我' : (item.senderName ?? '对方')}：${summary}`
    if (length + line.length > MAX_CONTEXT_CHARS) break
    length += line.length + 1
    lines.push(line)
  }

  const result: ImageContextResult = {
    context: lines.join('\n'),
    total: ready.length,
    analyzed,
    cached: cache.size,
    failed,
    unavailable,
  }
  input.onProgress?.({
    phase: 'done',
    done: selected.length,
    total: selected.length,
    cached: cache.size,
    failed,
  })
  return result
}
