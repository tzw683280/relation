import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/Button'
import { requireToken } from '@/features/auth/store'
import { readChatFile, saveChatFile } from './chat-file'

export function ChatFileImport() {
  const [data, setData] = useState<ReturnType<typeof readChatFile>>()
  const [busy, setBusy] = useState(false),
    [note, setNote] = useState('')
  async function selectFile(f?: File) {
    setData(undefined)
    setNote('')
    if (!f) return
    if (f.size > 64 * 1024 * 1024) {
      setNote('文件超过 64 MiB，请按日期分段导出后导入。')
      return
    }
    setBusy(true)
    try {
      setData(readChatFile(await f.text(), /\.jsonl$/i.test(f.name)))
    } catch {
      setNote('无法确认文件格式、时间或会话归属，请使用完整的单会话导出文件。')
    } finally {
      setBusy(false)
    }
  }
  async function save() {
    if (!data || busy) return
    setBusy(true)
    setNote('')
    try {
      const r = await saveChatFile(requireToken(), data)
      setNote('已保存 ' + r.imported + ' 条，跳过重复 ' + r.duplicates + ' 条。')
      setData(undefined)
    } catch (e) {
      setNote((e instanceof Error ? e.message : '保存失败') + ' 已写入消息保留，可重新尝试。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="surface-plain space-y-4 rounded-lg p-5">
      <h2 className="text-lg font-semibold">导入已导出的聊天记录</h2>
      <p className="text-sm text-ink-muted">
        请选择 Relation 保留时间和身份信息的 JSON 或 JSONL。已匹配的会话按消息 ID
        去重，其他会话独立保存为文件来源。
      </p>
      <input
        type="file"
        aria-label="选择聊天记录"
        accept=".json,.jsonl"
        disabled={busy}
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          void selectFile(file)
        }}
      />
      {data && (
        <div className="flex items-center gap-3">
          {data.head.conversation} · {data.messages.length} 条
          <Button disabled={busy} onClick={() => void save()}>
            确认导入
          </Button>
        </div>
      )}
      <p role="status">{busy ? '正在处理…' : note}</p>
      <Link className="text-accent" to="/analysis?mode=manage">
        其他聊天文件分析与整合 →
      </Link>
    </section>
  )
}
