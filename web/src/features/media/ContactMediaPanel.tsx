import { useEffect, useState } from 'react'

import { Icon } from '@/components/ui/Icon'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { SectionHeading } from '@/components/ui/SectionHeading'
import { fetchMediaBlob, getMediaStats, listMedia, type MediaItem, type MediaStats } from './api'

/**
 * 联系人媒体展示：图片与表情的缩略图、状态和数量。
 *
 * 只展示已提取的本地媒体；缺失/加密/失败状态如实标注，不伪装成正常图片。
 * 表情（含动态 GIF）只展示，不做任何 AI 识别。
 */

type Filter = 'all' | 'image' | 'sticker'

const STATUS_LABEL: Record<MediaItem['status'], string> = {
  ready: '已提取',
  encrypted: '加密未解码',
  missing: '源文件未下载',
  failed: '提取失败',
}

const KIND_LABEL: Record<MediaItem['kind'], string> = {
  image: '图片',
  sticker: '表情',
}

export function ContactMediaPanel({ token, contactId }: { token: string; contactId: string }) {
  const [items, setItems] = useState<MediaItem[]>([])
  const [stats, setStats] = useState<MediaStats | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [urls, setUrls] = useState<Record<string, string>>({})

  useEffect(() => {
    let cancelled = false
    void Promise.resolve()
      .then(async () => {
        if (cancelled) return
        setError(null)
        if (!token || !contactId) return
        setLoading(true)
        const [mediaItems, mediaStats] = await Promise.all([
          listMedia(token, contactId, { limit: 5000 }),
          getMediaStats(token, contactId).catch(() => null),
        ])
        if (cancelled) return
        setItems(mediaItems)
        setStats(mediaStats)
      })
      .catch(() => {
        if (!cancelled) setError('读取媒体列表失败，请稍后重试')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [token, contactId])

  useEffect(() => {
    if (!token) return
    const visible = items
      .filter((item) => filter === 'all' || item.kind === filter)
      .slice(0, 240)
      .filter((item) => item.status === 'ready' && (item.thumbSha256 || item.sha256))
    let cancelled = false
    const created: string[] = []
    const next: Record<string, string> = {}
    // 本机读取也限制并发，避免一次打开过多文件拖慢界面。
    const queue = [...visible]
    const worker = async () => {
      for (;;) {
        const item = queue.shift()
        if (!item || cancelled) return
        const sha = item.thumbSha256 ?? item.sha256
        if (!sha) continue
        try {
          const blob = await fetchMediaBlob(token, sha)
          if (cancelled) return
          const url = URL.createObjectURL(blob)
          created.push(url)
          next[item.id] = url
        } catch {
          // 单个文件读取失败保留状态占位，不影响其他媒体。
        }
      }
    }
    void Promise.all(Array.from({ length: Math.min(4, visible.length) }, () => worker())).then(
      () => {
        if (!cancelled) setUrls({ ...next })
      },
    )
    return () => {
      cancelled = true
      for (const url of created) URL.revokeObjectURL(url)
    }
  }, [items, filter, token])

  const visibleItems = items.filter((item) => filter === 'all' || item.kind === filter)
  const unavailable = stats
    ? stats.byStatus.missing + stats.byStatus.encrypted + stats.byStatus.failed
    : 0

  if (loading) {
    return <p className="text-[13px] text-ink-muted">正在读取媒体…</p>
  }
  if (error) {
    return (
      <p role="alert" className="flex items-center gap-1.5 text-[13px] text-danger">
        <Icon name="alert" size={14} />
        {error}
      </p>
    )
  }
  if (items.length === 0) {
    return (
      <div className="surface-plain flex flex-col gap-2 rounded-lg px-4 py-6 text-[13px] text-ink-muted">
        <p>该联系人还没有已提取的媒体。</p>
        <p className="text-[11px] leading-relaxed">
          在「导入」页选择「文本 + 图片 + 表情」完成提取后，图片与表情会显示在这里；
          动态表情只保存和展示，不做 AI 识别。
        </p>
      </div>
    )
  }

  const filters: Array<{ value: Filter; label: string }> = [
    { value: 'all', label: `全部 ${items.length}` },
    { value: 'image', label: `图片 ${stats?.images ?? 0}` },
    { value: 'sticker', label: `表情 ${stats?.stickers ?? 0}` },
  ]

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionHeading level={3} title="图片与表情" />
        <div
          className="segment-track inline-flex items-center gap-0.5 p-1"
          role="group"
          aria-label="媒体类型"
        >
          <LiquidIndicator value={filter} />
          {filters.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={filter === option.value}
              onClick={() => setFilter(option.value)}
              className={`h-7 rounded-full px-2.5 text-[11px] font-medium ${
                filter === option.value ? 'text-accent-hover' : 'text-ink-muted hover:text-ink'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {unavailable > 0 ? (
        <p className="flex items-center gap-1.5 text-[11px] leading-relaxed text-warn">
          <Icon name="alert" size={13} />有 {unavailable} 个媒体未能提取：未下载{' '}
          {stats?.byStatus.missing ?? 0} · 加密未解码 {stats?.byStatus.encrypted ?? 0} · 失败{' '}
          {stats?.byStatus.failed ?? 0}。 文件准备好后可重新选择「文本 + 图片 + 表情」提取。
        </p>
      ) : null}

      <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6">
        {visibleItems.map((item) => {
          const url = urls[item.id]
          return (
            <li
              key={item.id}
              className="surface-plain flex flex-col overflow-hidden rounded-lg border border-line"
            >
              <div className="flex aspect-square items-center justify-center overflow-hidden bg-surface-muted/40">
                {url && item.mime.startsWith('image/') ? (
                  <img
                    src={url}
                    alt={`${KIND_LABEL[item.kind]}${item.senderName ? ` · ${item.senderName}` : ''}`}
                    loading="lazy"
                    className="size-full object-cover"
                  />
                ) : (
                  <span className="px-2 text-center text-[10px] leading-relaxed text-ink-muted">
                    {item.status !== 'ready'
                      ? STATUS_LABEL[item.status]
                      : item.mime.startsWith('image/')
                        ? '正在载入'
                        : '该格式暂不支持预览'}
                  </span>
                )}
              </div>
              <div className="flex flex-col gap-0.5 px-2 py-1.5">
                <span className="text-[10px] text-ink-muted">
                  {KIND_LABEL[item.kind]}
                  {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
                </span>
                <span className="truncate text-[10px] text-ink-soft">
                  {item.senderIsSelf ? '我' : (item.senderName ?? '未知发送者')}
                </span>
              </div>
            </li>
          )
        })}
      </ul>
      {visibleItems.length > 240 ? (
        <p className="text-[11px] text-ink-muted">仅展示前 240 个媒体；完整媒体可通过 ZIP 导出。</p>
      ) : null}
    </div>
  )
}
