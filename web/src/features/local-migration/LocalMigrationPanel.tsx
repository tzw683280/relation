import { useState } from 'react'

import {
  detectLocalMigrationData,
  runLocalMigration,
  type LocalMigrationProgress,
  type LocalMigrationResult,
  type LocalMigrationSnapshot,
} from '@/features/local-migration/migrate'
import { toAppError } from '@/lib/errors'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { Icon } from '@/components/ui/Icon'
import { Progress } from '@/components/ui/Progress'
import { useToast } from '@/components/ui/Toast'

function messageOf(error: unknown): string {
  return toAppError(error).message
}

/**
 * 旧设备历史数据迁移：只读本机旧加密库，上传后由云端按 legacy-local 键去重。
 * 本机原始数据在任何情况下都不会被删除。
 */
export function LocalMigrationPanel() {
  const toast = useToast()
  const [snapshot, setSnapshot] = useState<LocalMigrationSnapshot | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<LocalMigrationProgress | null>(null)
  const [result, setResult] = useState<LocalMigrationResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const handleDetect = async () => {
    setDetecting(true)
    setError(null)
    try {
      const data = await detectLocalMigrationData()
      setSnapshot(data)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setDetecting(false)
    }
  }

  const handleMigrate = async () => {
    setRunning(true)
    setError(null)
    setResult(null)
    try {
      const outcome = await runLocalMigration(setProgress)
      setResult(outcome)
      toast.show({
        title: '旧数据迁移已执行',
        description: `联系人 ${outcome.contacts.imported} · 会话 ${outcome.conversations.imported} · 消息 ${outcome.messages.imported} · 报告 ${outcome.reports.imported}；本机数据仍保留。`,
        tone: 'success',
      })
      const refreshed = await detectLocalMigrationData()
      setSnapshot(refreshed)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setRunning(false)
      setProgress(null)
    }
  }

  const hasData = snapshot
    ? snapshot.contacts + snapshot.conversations + snapshot.messages + snapshot.reports > 0
    : false

  return (
    <section
      aria-label="旧设备历史数据迁移"
      className="surface-plain flex flex-col gap-4 rounded-lg p-5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-2 text-sm font-semibold text-ink">
          <Icon name="upload" size={16} className="text-accent" />
          旧设备历史数据迁移
        </span>
        <Badge tone="outline">旧加密库 → 当前数据空间</Badge>
        <Badge tone="success">不删除本机数据</Badge>
      </div>
      <p className="max-w-3xl text-[12px] leading-relaxed text-ink-muted text-pretty">
        扫描本机 IndexedDB 中旧版本的联系人、会话、聊天记录与报告，解密后写入当前数据空间。
        重复记录会去重，无法解密或缺少时间的记录会计入「未迁移」。本机原记录会保留。
      </p>

      {snapshot ? (
        <div className="flex flex-col gap-2 rounded-md border border-line bg-surface-muted/40 px-3 py-2.5">
          {!snapshot.vaultReady ? (
            <p className="text-[11px] text-warn">{snapshot.warning}</p>
          ) : null}
          <div className="grid grid-cols-2 gap-2 text-[12px] text-ink-soft sm:grid-cols-4">
            <span>
              联系人 <span className="tabular-nums text-ink">{snapshot.contacts}</span>
              {snapshot.readableContacts !== snapshot.contacts ? (
                <span className="text-ink-muted">（可读 {snapshot.readableContacts}）</span>
              ) : null}
            </span>
            <span>
              会话 <span className="tabular-nums text-ink">{snapshot.conversations}</span>
            </span>
            <span>
              消息 <span className="tabular-nums text-ink">{snapshot.messages}</span>
            </span>
            <span>
              报告 <span className="tabular-nums text-ink">{snapshot.reports}</span>
            </span>
          </div>
          <p className="text-[10px] text-ink-muted">{snapshot.warning}</p>
        </div>
      ) : null}

      {running && progress ? (
        <Progress
          value={progress.current}
          max={Math.max(progress.total, 1)}
          label={progress.label}
          description={`${progress.current} / ${progress.total}`}
        />
      ) : null}

      {result ? (
        <div className="flex flex-col gap-1 rounded-md border border-line bg-surface-muted/40 px-3 py-2 text-[11px] text-ink-soft">
          <p>
            联系人：新增 {result.contacts.imported}，已存在 {result.contacts.existing}，未迁移{' '}
            {result.contacts.unsupported}
          </p>
          <p>
            会话：新增 {result.conversations.imported}，已存在 {result.conversations.existing}
            ，未迁移 {result.conversations.unsupported}
          </p>
          <p>
            消息：新增 {result.messages.imported}，重复跳过 {result.messages.duplicates}，未迁移{' '}
            {result.messages.unsupported}
          </p>
          <p>
            报告：新增 {result.reports.imported}，已存在 {result.reports.existing}，未迁移{' '}
            {result.reports.unsupported}
          </p>
          <p className="text-ink-muted">本机原始数据未删除；失败与无法解密的数据仍保留在本机。</p>
          {result.errors.length === 0 &&
          result.contacts.unsupported === 0 &&
          result.conversations.unsupported === 0 &&
          result.messages.unsupported === 0 &&
          result.reports.unsupported === 0 ? (
            <p className="text-ink-muted">
              全部可读数据已迁移。如需释放旧版存储，可到「数据」页清理旧版业务数据，设备密钥与备份结构会保留。
            </p>
          ) : null}
          {result.errors.length > 0 ? (
            <ul className="mt-1 flex flex-col gap-0.5 text-danger">
              {result.errors.slice(0, 5).map((item) => (
                <li key={item}>{item}</li>
              ))}
              {result.errors.length > 5 ? (
                <li>其余 {result.errors.length - 5} 条错误已省略</li>
              ) : null}
            </ul>
          ) : null}
        </div>
      ) : null}

      {error ? <p className="text-[12px] text-danger">{error}</p> : null}

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void handleDetect()}
          disabled={detecting || running}
        >
          {detecting ? '正在扫描…' : '扫描本机旧数据'}
        </Button>
        <Button
          size="sm"
          onClick={() => void handleMigrate()}
          disabled={running || !snapshot || !snapshot.vaultReady || !hasData}
        >
          {running ? '正在迁移…' : '迁移到当前数据空间'}
        </Button>
      </div>
    </section>
  )
}
