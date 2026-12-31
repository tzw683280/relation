import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { requireToken } from '@/features/auth/store'
import { listCloudMessages, type CloudMessage } from '@/features/import/cloud'

const PAGE_SIZE = 80

const KIND_LABEL: Record<string, string> = {
  text: '文本',
  image: '图片',
  voice: '语音',
  video: '视频',
  file: '文件',
  sticker: '表情',
  system: '系统消息',
  app: '应用消息',
  other: '其他消息',
}

function formatTime(iso: string | null): string {
  if (!iso) return '暂无'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '暂无'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function dayBounds(value: string): { start: string; end: string } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const start = new Date(`${value}T00:00:00`)
  const end = new Date(`${value}T23:59:59.999`)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null
  return { start: start.toISOString(), end: end.toISOString() }
}

export function ChatHistoryPanel({
  conversationId,
  totalHint,
}: {
  conversationId: string
  totalHint?: number
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const [messages, setMessages] = useState<CloudMessage[]>([])
  const [total, setTotal] = useState(totalHint ?? 0)
  const [loading, setLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [date, setDate] = useState('')
  const [mode, setMode] = useState<'latest' | 'search' | 'date'>('latest')

  const loadLatest = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const page = await listCloudMessages(requireToken(), {
        conversationId,
        limit: PAGE_SIZE,
        offset: 0,
        order: 'desc',
      })
      setMessages([...page.items].reverse())
      setTotal(page.total)
      setMode('latest')
      requestAnimationFrame(() => {
        if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
      })
    } catch {
      setError('读取聊天记录失败')
    } finally {
      setLoading(false)
    }
  }, [conversationId])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadLatest()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [loadLatest])

  const loadOlder = async () => {
    if (loadingOlder || mode !== 'latest' || messages.length >= total) return
    setLoadingOlder(true)
    const previousHeight = scroller.current?.scrollHeight ?? 0
    try {
      const page = await listCloudMessages(requireToken(), {
        conversationId,
        limit: PAGE_SIZE,
        offset: messages.length,
        order: 'desc',
      })
      setMessages((current) => [...[...page.items].reverse(), ...current])
      setTotal(page.total)
      requestAnimationFrame(() => {
        if (!scroller.current) return
        scroller.current.scrollTop = scroller.current.scrollHeight - previousHeight
      })
    } catch {
      setError('读取更早的聊天记录失败')
    } finally {
      setLoadingOlder(false)
    }
  }

  const runSearch = async () => {
    const keyword = query.trim()
    if (!keyword) {
      await loadLatest()
      return
    }
    setLoading(true)
    setError(null)
    try {
      const page = await listCloudMessages(requireToken(), {
        conversationId,
        limit: 500,
        offset: 0,
        order: 'asc',
        q: keyword,
      })
      setMessages(page.items)
      setTotal(page.total)
      setSearch(keyword)
      setMode('search')
    } catch {
      setError('搜索聊天记录失败')
    } finally {
      setLoading(false)
    }
  }

  const jumpToDate = async () => {
    const bounds = dayBounds(date)
    if (!bounds) return
    setLoading(true)
    setError(null)
    try {
      const page = await listCloudMessages(requireToken(), {
        conversationId,
        limit: 500,
        offset: 0,
        order: 'asc',
        start: bounds.start,
        end: bounds.end,
      })
      setMessages(page.items)
      setTotal(page.total)
      setMode('date')
    } catch {
      setError('按日期定位失败')
    } finally {
      setLoading(false)
    }
  }

  const caption = useMemo(() => {
    if (mode === 'search') return `搜索「${search}」共 ${total} 条`
    if (mode === 'date') return `${date} 共 ${total} 条`
    return `已显示 ${messages.length} / ${total} 条，默认从最新消息开始`
  }, [date, messages.length, mode, search, total])

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <Input
            label="搜索聊天记录"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void runSearch()
            }}
            placeholder="搜索已导入的全部消息"
          />
        </div>
        <Input
          label="按日期定位"
          type="date"
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => void runSearch()}>
            搜索
          </Button>
          <Button size="sm" variant="secondary" onClick={() => void jumpToDate()}>
            定位
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void loadLatest()}>
            回到最新
          </Button>
        </div>
      </div>

      <div
        ref={scroller}
        className="surface-plain max-h-[520px] overflow-auto rounded-lg"
        onScroll={(event) => {
          if (event.currentTarget.scrollTop < 48) void loadOlder()
        }}
      >
        {mode === 'latest' && messages.length < total ? (
          <div className="flex justify-center p-3">
            <Button
              size="sm"
              variant="ghost"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? '正在加载更早的消息…' : '向上加载历史消息'}
            </Button>
          </div>
        ) : null}
        {loading ? (
          <p className="p-5 text-[13px] text-ink-muted">正在读取聊天记录…</p>
        ) : messages.length === 0 ? (
          <p className="p-5 text-[13px] text-ink-muted">没有可展示的消息。</p>
        ) : (
          <ul className="divide-y divide-line">
            {messages.map((message) => (
              <li key={message.id} className="flex flex-col gap-1 px-4 py-2.5">
                <div className="flex items-center gap-2 text-[11px] text-ink-muted">
                  <span className="tabular-nums">{formatTime(message.sentAt)}</span>
                  <span>{message.senderIsSelf ? '我' : (message.senderName ?? '未知发送者')}</span>
                  <Badge tone={message.kind === 'text' ? 'neutral' : 'outline'}>
                    {KIND_LABEL[message.kind] ?? message.kind}
                  </Badge>
                </div>
                <p className="text-[13px] whitespace-pre-wrap text-ink-soft">
                  {message.kind === 'text'
                    ? message.content
                    : `[${KIND_LABEL[message.kind] ?? message.kind}] 本轮不上传媒体文件`}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-[12px] text-danger">
          {error}
        </p>
      ) : (
        <p className="text-[11px] text-ink-muted">{caption}。微信和 QQ 使用同一套查看方式。</p>
      )}
    </div>
  )
}
