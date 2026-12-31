import { beginTask } from '@/features/tasks/tasks'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { LiquidIndicator } from '@/components/ui/LiquidIndicator'
import { Button } from '@/components/ui/Button'
import { Input, Select } from '@/components/ui/Input'
import { PageHeader } from '@/components/common/PageHeader'
import { ContactAvatar } from '@/components/common/ContactAvatar'
import { listContactOverview, type CloudContactOverview } from '@/features/import/cloud'
import { requireToken } from '@/features/auth/store'
import { usePlatformStore } from '@/store/usePlatformStore'
import {
  estimateExport,
  exportMany,
  type ExportFormat,
  type ExportContact,
} from '@/features/export/conversation-export'
import { ReportExportPanel } from '@/features/export/ReportExportPanel'
import { Tabs, tabPanelProps } from '@/components/ui/Tabs'

function dates(mode: string, from: string, to: string) {
  const end = new Date()
  end.setHours(23, 59, 59, 999)
  const start = new Date(end)
  start.setHours(0, 0, 0, 0)
  if (mode === 'custom') {
    if (!from || !to || from > to) return null
    return {
      start: new Date(from + 'T00:00:00').toISOString(),
      end: new Date(to + 'T23:59:59.999').toISOString(),
      rangeName: from + '至' + to,
    }
  }
  if (mode === 'all') return { rangeName: '全部时间' }
  start.setDate(start.getDate() - Number(mode) + 1)
  return { start: start.toISOString(), end: end.toISOString(), rangeName: '最近' + mode + '天' }
}

export function ExportPage() {
  const [params, setParams] = useSearchParams()
  const target = params.get('contactId')
  const tab = params.get('tab') === 'reports' ? 'reports' : 'chat'
  const current = usePlatformStore((s) => s.platform)
  const [source, setSource] = useState<string>('')
  const [all, setAll] = useState<CloudContactOverview[]>([])
  const [ids, setIds] = useState<string[]>([])
  const [q, setQ] = useState('')
  const [mode, setMode] = useState('all'),
    [from, setFrom] = useState(''),
    [to, setTo] = useState('')
  const [format, setFormat] = useState<ExportFormat>('html')
  const [flags, setFlags] = useState({
    anonymous: false,
    excludeSystem: false,
    hideTime: false,
    hideMedia: false,
    hideQuote: false,
    includeAvatar: true,
  })
  const [plan, setPlan] = useState<ExportContact[] | null>(null)
  const [error, setError] = useState(''),
    [result, setResult] = useState('')
  const [retry, setRetry] = useState(0),
    [progress, setProgress] = useState<number | null>(null)
  const [saved, setSaved] = useState<{
    openFile: () => Promise<void>
    openFolder: () => Promise<void>
  } | null>(null)
  const active = useRef<AbortController | null>(null)
  const busy = progress !== null
  useEffect(() => {
    let live = true
    Promise.resolve()
      .then(() => listContactOverview(requireToken()))
      .then((rows) => {
        if (!live) return
        const selected = rows.find((c) => c.id === target)
        setAll(rows)
        setIds(selected ? [selected.id] : [])
        setSource(selected?.source ?? current)
      })
      .catch(() => {
        if (live) setError('无法读取本机会话，请重试')
      })
    return () => {
      live = false
    }
  }, [target, current, retry])
  const shown = all.filter(
    (c) =>
      c.source === source &&
      [c.displayName, c.remark].join(' ').toLowerCase().includes(q.trim().toLowerCase()),
  )
  const contacts = useMemo(
    () => all.filter((c) => c.source === source && ids.includes(c.id) && !c.needsReview),
    [all, source, ids],
  )
  const range = useMemo(() => dates(mode, from, to), [mode, from, to])
  const [estimateKey, setEstimateKey] = useState<unknown>()
  const excludeSystem = format !== 'zip' && flags.excludeSystem
  const key = useMemo(
    () => ({ contacts, range, system: excludeSystem }),
    [contacts, range, excludeSystem],
  )
  useEffect(() => {
    const controller = new AbortController()
    async function count() {
      if (!range || !contacts.length) return
      const items: ExportContact[] = []
      for (const contact of contacts) {
        const data = await estimateExport({
          token: requireToken(),
          contact,
          format: 'json',
          ...range,
          excludeSystem,
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (data.count) items.push({ ...contact, expected: data.count, snapshot: data.snapshot })
      }
      setPlan(items)
      setEstimateKey(key)
      setError('')
    }
    void count().catch((e) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '无法估算数量')
    })
    return () => controller.abort()
  }, [key, range, contacts, excludeSystem])
  const ready = key === estimateKey ? plan : null
  const total = ready?.reduce((n, c) => n + (c.expected ?? 0), 0) ?? 0
  function chooseIds(next: string[]) {
    setIds(next)
    // 原始媒体包只支持单会话；多选时回到可自动打包的分隔格式。
    if (next.length > 1 && format === 'zip') setFormat('html')
  }
  async function save() {
    if (!ready?.[0] || !range || active.current) return
    const controller = new AbortController()
    const task = beginTask({
      key: 'chat-export',
      kind: '聊天记录导出',
      stage: '选择保存位置',
      name: ready.length + ' 个会话',
      path: '/export',
      stop: () => {
        task?.patch({ control: 'stopping' })
        controller.abort()
      },
    })
    if (!task) {
      setError('已有导出任务，请在任务中心查看。')
      return
    }
    let written = 0
    task.bind(controller.signal)
    active.current = controller
    setProgress(0)
    setError('')
    setResult('')
    setSaved(null)
    try {
      const options = {
        token: requireToken(),
        contact: ready[0],
        format,
        ...range,
        ...(format === 'zip' ? {} : flags),
        signal: controller.signal,
        onProgress: (n: number) => {
          written += n
          setProgress(written)
          task.patch({ stage: '生成文件', progress: written + ' / ' + total + ' 条' })
        },
        onClosing: () => task.patch({ stage: '关闭文件', stop: undefined }),
      }
      const r = await exportMany(options, ready)
      setResult('已保存 · ' + r.count + ' 条 · ' + r.fileName)
      task.finish('completed', {
        stage: '写入完成',
        detail: r.count + ' 条 · 已保存',
        openFile: r.openFile,
        openFolder: r.openFolder,
      })
      setSaved({ openFile: r.openFile, openFolder: r.openFolder })
    } catch (e) {
      if (controller.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
        setResult('已取消导出')
        task.finish('cancelled', { stage: '已取消导出' })
      } else {
        const detail = e instanceof Error ? e.message : '导出失败，请重试'
        setError(detail)
        task.finish('failed', { detail }, e)
      }
    } finally {
      active.current = null
      setProgress(null)
    }
  }
  async function open(target: 'file' | 'folder') {
    try {
      if (target === 'file') await saved!.openFile()
      else await saved!.openFolder()
    } catch {
      setError(target === 'file' ? '请从保存位置打开文件' : '请从保存位置打开文件夹')
    }
  }
  return (
    <>
      <PageHeader
        title="导出"
        description="聊天记录与关系报告分开导出。文件未加密，请妥善保管。"
        accent="sage"
      />
      <Tabs
        idPrefix="export"
        label="导出类型"
        value={tab}
        onChange={(value) => {
          const next = new URLSearchParams(params)
          if (value === 'reports') next.set('tab', 'reports')
          else next.delete('tab')
          setParams(next, { replace: true })
        }}
        items={[
          { value: 'chat', label: '聊天记录' },
          { value: 'reports', label: '关系报告' },
        ]}
      />
      {tab === 'reports' ? (
        <div {...tabPanelProps('export', 'reports')}>
          <ReportExportPanel contactId={target} />
        </div>
      ) : (
        <div {...tabPanelProps('export', 'chat')}>
          <fieldset
            disabled={busy}
            className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]"
          >
            <section className="flex min-w-0 flex-col gap-4">
              <div
                role="group"
                aria-label="导出来源"
                className="segment-track flex gap-0.5 overflow-x-auto p-1"
              >
                <LiquidIndicator value={source} />
                {['wechat', 'qq', 'file']
                  .filter((s) => s !== 'file' || all.some((c) => c.source === 'file'))
                  .map((s) => (
                    <button
                      type="button"
                      key={s}
                      aria-pressed={source === s}
                      className="h-8 rounded-full px-3.5 text-[13px] font-medium text-ink-muted aria-pressed:text-accent-hover disabled:opacity-50"
                      onClick={() => {
                        setIds([])
                        setSource(s)
                        setQ('')
                        setFormat('html')
                      }}
                    >
                      {{ wechat: '微信', qq: 'QQ', file: '文件导入' }[s]}
                    </button>
                  ))}
              </div>
              <Input
                label="搜索联系人或群聊"
                leadingIcon="search"
                type="search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    chooseIds([
                      ...new Set([
                        ...ids,
                        ...shown.filter((c) => !c.needsReview && c.messageCount).map((c) => c.id),
                      ]),
                    ])
                  }
                >
                  全选当前列表
                </Button>
                <Button size="sm" variant="ghost" onClick={() => chooseIds([])}>
                  取消全选
                </Button>
                已选 {contacts.length}
              </div>
              <div className="option-group surface-plain max-h-[54vh] overflow-auto divide-y divide-line rounded-lg">
                <LiquidIndicator value={ids.join(',')} />
                {shown.map((c) => (
                  <label
                    key={c.id}
                    className="session-row flex cursor-pointer items-center gap-3 p-3"
                  >
                    <input
                      type="checkbox"
                      checked={ids.includes(c.id)}
                      disabled={!!c.needsReview || !c.messageCount}
                      onChange={(e) =>
                        chooseIds(
                          e.target.checked ? [...ids, c.id] : ids.filter((id) => id !== c.id),
                        )
                      }
                    />
                    <ContactAvatar
                      name={c.displayName}
                      avatarUrl={c.avatarUrl}
                      platform={source}
                      isGroup={c.kind === 'group'}
                    />
                    <span className="flex-1 truncate">{c.displayName}</span>
                    <span className="text-xs text-ink-muted">
                      {c.needsReview
                        ? '归属待核对'
                        : (c.kind === 'group' ? '群聊 · ' : '') + c.messageCount + ' 条'}
                    </span>
                  </label>
                ))}
                {!shown.length && (
                  <p className="p-8 text-center text-sm text-ink-muted">
                    {source ? '没有匹配的已保存会话' : '正在读取本机记录…'}
                  </p>
                )}
              </div>
            </section>
            <section className="surface-plain flex min-w-0 flex-col gap-4 rounded-lg p-5">
              <Select label="时间范围" value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="all">全部记录</option>
                <option value="7">最近 7 天</option>
                <option value="30">最近 30 天</option>
                <option value="custom">自定义日期</option>
              </Select>
              {mode === 'custom' && (
                <>
                  <Input
                    label="开始日期"
                    type="date"
                    value={from}
                    onChange={(e) => setFrom(e.target.value)}
                  />
                  <Input
                    label="结束日期"
                    type="date"
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                  />
                </>
              )}
              <Select
                label="文件格式"
                value={format}
                onChange={(e) => setFormat(e.target.value as ExportFormat)}
              >
                {['html', 'json', 'jsonl', 'txt', 'csv', 'markdown'].map((f) => (
                  <option key={f} value={f}>
                    {f === 'markdown' ? 'Markdown' : f.toUpperCase()}
                  </option>
                ))}
                <option value="zip" disabled={contacts.length > 1}>
                  原始媒体包 ZIP（仅单会话）
                </option>
              </Select>
              {format !== 'zip' && (
                <>
                  {(
                    [
                      ['includeAvatar', '包含可用本地头像'],
                      ['excludeSystem', '排除系统消息'],
                      ['hideMedia', '隐藏媒体占位符'],
                      ['anonymous', '匿名化姓名与标识'],
                      ['hideTime', '隐藏消息时间'],
                      ['hideQuote', '隐藏引用内容'],
                    ] as const
                  )
                    .filter(
                      ([k]) =>
                        k !== 'includeAvatar' ||
                        (format === 'html' &&
                          !flags.anonymous &&
                          source === 'qq' &&
                          contacts.some((c) => c.kind === 'direct' && c.avatarUrl)),
                    )
                    .map(([k, label]) => (
                      <label
                        key={k}
                        className="flex cursor-pointer items-center justify-between gap-3 text-sm"
                      >
                        <input
                          type="checkbox"
                          role="switch"
                          className="order-last"
                          checked={flags[k]}
                          onChange={() => setFlags({ ...flags, [k]: !flags[k] })}
                        />
                        {label}
                      </label>
                    ))}
                  {flags.anonymous && (
                    <p className="text-xs text-ink-muted">
                      正文与引用中的个人信息仍会保留，分享前请核对。
                    </p>
                  )}
                </>
              )}
              <p
                role="status"
                className="border-t border-line pt-4 text-sm text-ink-soft tabular-nums"
              >
                {!range
                  ? '请填写有效日期'
                  : !contacts.length
                    ? '请选择会话'
                    : ready
                      ? '预计 ' +
                        total +
                        ' 条' +
                        (ready.length > 1 ? ' · 分会话打包 ZIP' : '') +
                        (contacts.length > ready.length ? ' · 跳过空会话' : '')
                      : '正在统计…'}
              </p>
              <Button
                disabled={!total || busy || (format === 'zip' && contacts.length !== 1)}
                leadingIcon="download"
                onClick={() => void save()}
              >
                选择位置并导出
              </Button>
            </section>
          </fieldset>
          {busy && (
            <div
              className="surface-plain flex flex-wrap items-center gap-3 rounded-lg p-4"
              role="status"
            >
              <progress value={progress ?? 0} max={total} />
              {progress} / {total}
              <Button variant="secondary" onClick={() => active.current?.abort()}>
                取消导出
              </Button>
            </div>
          )}
          {result && (
            <p role="status">
              {result}{' '}
              {saved && (
                <>
                  <Button variant="ghost" onClick={() => void open('file')}>
                    打开文件
                  </Button>
                  <Button variant="ghost" onClick={() => void open('folder')}>
                    打开所在文件夹
                  </Button>
                </>
              )}
            </p>
          )}
          {error && (
            <p role="alert" className="text-danger">
              {error}{' '}
              <Button
                variant="ghost"
                onClick={() => {
                  setError('')
                  setRetry((n) => n + 1)
                }}
              >
                重新读取
              </Button>
            </p>
          )}
        </div>
      )}
    </>
  )
}
